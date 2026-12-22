#!/usr/bin/env bash
# Builds, checks, packs and publishes every public OMEGA package to npm as @omegavaultrh/* in dependency order: the SDK
# (domain, crypto, chain, security, sdk, privacy), the MCP server (mcp), the agent framework tools (agent-tools) and the
# x402 seller middleware (x402-seller). The list is SDK_PACKAGES in scripts/sdk/packages.mjs; all of them are released
# together with one version.
#
#   scripts/publish-sdk.sh                       everything, but `npm publish --dry-run` only (the default)
#   scripts/publish-sdk.sh --publish             really publish (asks you to type the version to confirm)
#   scripts/publish-sdk.sh --publish --otp 123456   with a one-time password from your authenticator
#   options: --tag <dist-tag> (default latest; use "next" for a pre-release), --skip-consumer (no fresh-project test)
#
# Real publishing needs `npm login` as an owner of the @omegavaultrh npm scope (the omegavaultrh account), with two-factor authentication.
# Packages already on npm at this version are skipped, so a run that stopped half-way can be repeated.
set -euo pipefail

PUBLISH=0
OTP=""
TAG="latest"
CONSUMER=1
while [ $# -gt 0 ]; do
  case "$1" in
    --publish) PUBLISH=1 ;;
    --dry-run) PUBLISH=0 ;;
    --otp) OTP="${2:?--otp needs a code}"; shift ;;
    --tag) TAG="${2:?--tag needs a name}"; shift ;;
    --skip-consumer) CONSUMER=0 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

cd "$(git rev-parse --show-toplevel)"
# Dependency order, from scripts/sdk/packages.mjs (the same list the build, stage, pack and consumer test use).
PACKAGES=()
while IFS= read -r p; do PACKAGES+=("$p"); done < <(node --input-type=module -e "import { SDK_PACKAGES } from './scripts/sdk/packages.mjs'; console.log(SDK_PACKAGES.join('\n'))")
[ "${#PACKAGES[@]}" -gt 0 ] || { echo "no packages in scripts/sdk/packages.mjs" >&2; exit 1; }
SCOPE="@omegavaultrh"

step() { printf '\n== %s\n' "$*"; }

VERSION=$(node -p "require('./packages/sdk/package.json').version")
for p in "${PACKAGES[@]}"; do
  v=$(node -p "require('./packages/$p/package.json').version")
  [ "$v" = "$VERSION" ] || { echo "packages/$p is at $v, packages/sdk at $VERSION: the packages are released with one version" >&2; exit 1; }
done
SDK_VERSION=$(sed -n "s/^export const SDK_VERSION = '\(.*\)' as const;$/\1/p" packages/sdk/src/sdk.ts)
[ "$SDK_VERSION" = "$VERSION" ] || { echo "SDK_VERSION in packages/sdk/src/sdk.ts is $SDK_VERSION, package.json says $VERSION" >&2; exit 1; }
MCP_VERSION=$(sed -n "s/^export const OMEGA_MCP_VERSION = '\(.*\)' as const;$/\1/p" packages/mcp/src/tools.ts)
[ "$MCP_VERSION" = "$VERSION" ] || { echo "OMEGA_MCP_VERSION in packages/mcp/src/tools.ts is $MCP_VERSION, package.json says $VERSION" >&2; exit 1; }

if [ "$PUBLISH" = 1 ]; then
  [ -z "$(git status --porcelain)" ] || { echo "the working tree has uncommitted changes; publish from a clean checkout" >&2; exit 1; }
  npm whoami >/dev/null 2>&1 || { echo "not logged in to npm: run npm login first" >&2; exit 1; }
fi

step "install from the lockfile"
pnpm install --frozen-lockfile

step "type-check the packages"
for p in "${PACKAGES[@]}"; do pnpm --filter "@omega/$p" typecheck; done

step "test the packages"
pnpm exec vitest run "${PACKAGES[@]/#/packages/}"

step "build, stage, check and pack"
node scripts/sdk/build.mjs --pack

if [ "$CONSUMER" = 1 ]; then
  step "install the tarballs in a fresh project, run the examples, type-check"
  node scripts/sdk/consumer-test.mjs
fi

step "files in each package"
for p in "${PACKAGES[@]}"; do (cd "dist-npm/$p" && npm pack --dry-run 2>&1 | sed -n '/Tarball Contents/,/Tarball Details/p' | grep -v 'Tarball Details'); done

if [ "$PUBLISH" = 1 ]; then
  echo
  echo "About to publish ${PACKAGES[*]/#/$SCOPE/} at version $VERSION with dist-tag \"$TAG\"."
  [ -t 0 ] || { echo "refusing to publish without a terminal to confirm" >&2; exit 1; }
  read -r -p "Type $VERSION to publish: " answer
  [ "$answer" = "$VERSION" ] || { echo "not confirmed; nothing published"; exit 1; }
fi

step "npm publish$([ "$PUBLISH" = 1 ] || echo ' --dry-run')"
for p in "${PACKAGES[@]}"; do
  name="$SCOPE/$p"
  tgz="dist-npm/tarballs/omegavaultrh-$p-$VERSION.tgz"
  [ -f "$tgz" ] || { echo "missing $tgz" >&2; exit 1; }
  if [ "$(npm view "$name@$VERSION" version 2>/dev/null || true)" = "$VERSION" ]; then
    echo "$name@$VERSION is already on npm; skipped"
    continue
  fi
  args=(publish "$tgz" --access public --tag "$TAG")
  [ -n "$OTP" ] && args+=(--otp "$OTP")
  [ "$PUBLISH" = 1 ] || args+=(--dry-run)
  npm "${args[@]}"
done

if [ "$PUBLISH" = 1 ]; then
  git tag -a "sdk-v$VERSION" -m "SDK $VERSION on npm" 2>/dev/null && echo "tagged sdk-v$VERSION (push it with: git push origin sdk-v$VERSION)" || true
  cat <<EOF

Published. Next:
  1. in apps/docs/content/releases.json set the switches of what is now on npm to true (for example "release030OnNpm",
     "agentToolsOnNpm"), run pnpm --filter @omega/docs build, commit and deploy the docs;
  2. move the release's changelog entry out of "Unreleased" (apps/docs/content/changelog.md);
  3. redeploy the hosted MCP server (services/mcp-http) so /health reports $VERSION.
EOF
else
  echo
  echo "Dry run only: nothing was published. Run with --publish to publish."
fi
