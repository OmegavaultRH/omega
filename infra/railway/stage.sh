#!/bin/sh
# Builds a minimal upload directory for one Railway service, so `railway up <dir> --path-as-root` uploads only what
# the service needs: root workspace files, packages/*, services/* (without data/ dirs or databases) and the
# package.json of each app (pnpm checks every workspace manifest against the frozen lockfile), plus the service's
# Dockerfile + railway.json at the root of the upload, and the published contracts/deployments/<chainId>/omega.json
# (checked against the generated packages/chain/src/deployments.<chainId>.ts first). Never copies .env files, databases, keys or node_modules.
#
#   infra/railway/stage.sh <api|settlement|monitoring|relayer|mcp-http|x402-facilitator|ceremony> [dest-dir]
#
# `ceremony` is not a workspace service: it stages only contracts/circuits/{package.json,package-lock.json,src,ceremony}
# and infra/railway/ceremony (no build/, no node_modules, no upload tokens or ceremony data).
#
# Prints the directory. Does not talk to Railway.
set -eu
svc="${1:-}"
case "$svc" in
  api) def=infra/railway ;;
  settlement | monitoring | relayer | mcp-http | x402-facilitator | ceremony) def="infra/railway/$svc" ;;
  *) echo "usage: $0 <api|settlement|monitoring|relayer|mcp-http|x402-facilitator|ceremony> [dest-dir]" >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/../.." && pwd)
dest="${2:-$(mktemp -d "${TMPDIR:-/tmp}/omega-railway-$svc.XXXXXX")}"
mkdir -p "$dest"
if [ -n "$(ls -A "$dest")" ]; then echo "$dest is not empty" >&2; exit 1; fi

cd "$root"
if [ "$svc" = ceremony ]; then
  mkdir -p "$dest/contracts/circuits" "$dest/infra/railway"
  cp contracts/circuits/package.json contracts/circuits/package-lock.json "$dest/contracts/circuits/"
  rsync -a --exclude node_modules --exclude build --exclude '*.zkey' --exclude '*.ptau' --exclude 'upload-tokens.json' \
    --exclude 'host-queue.json' --exclude '.env' --exclude '.env.*' --exclude '*.pem' --exclude '*.key' \
    contracts/circuits/src contracts/circuits/ceremony "$dest/contracts/circuits/"
  rsync -a infra/railway/ceremony "$dest/infra/railway/"
  cp "$def/Dockerfile" "$def/railway.json" "$dest/"
  cp .gitignore "$dest/.gitignore"
  if find "$dest" \( -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.key' -o -name '*.zkey' -o -name '*.ptau' -o -name 'upload-tokens.json' -o -name 'host-queue.json' \) ! -name '*.example' | grep -q .; then
    echo "refusing: secret-like or ceremony data files in $dest" >&2
    exit 1
  fi
  echo "$dest"
  exit 0
fi
# The services read Omega addresses from packages/chain/src/deployments.<chainId>.ts (INDEXER_OMEGA_DEPLOYMENTS=auto),
# generated from contracts/deployments/<chainId>/omega.json. Refuse to stage a build whose generated file is stale.
for j in contracts/deployments/*/omega.json; do
  [ -f "$j" ] || continue
  c=$(basename "$(dirname "$j")")
  case "$c" in *[!0-9]*) continue ;; esac # e2e-exec-* and other scratch folders are not deployments
  if ! node packages/chain/scripts/gen-deployments.mjs --chain "$c" --check >/dev/null 2>&1; then
    echo "refusing: packages/chain/src/deployments.$c.ts is out of date with $j (run node packages/chain/scripts/gen-deployments.mjs --chain $c)" >&2
    exit 1
  fi
done
for f in package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json; do cp "$f" "$dest/"; done
rsync -a \
  --exclude node_modules --exclude dist --exclude '/services/*/data' --exclude '*.sqlite' --exclude '*.sqlite-*' \
  --exclude '.env' --exclude '.env.*' --exclude '*.local.json' --exclude '*.pem' --exclude '*.key' \
  --include '/packages/***' --include '/services/***' --include '/infra/' --include '/infra/railway/***' --exclude '*' \
  ./ "$dest/"
for a in apps/*/; do
  [ -f "$a/package.json" ] || continue
  case "$a" in apps/mobile/) continue ;; esac # standalone npm project, not in the pnpm workspace
  mkdir -p "$dest/$a" && cp "$a/package.json" "$dest/$a/"
done
# The published deployments files themselves (public addresses + tx hashes, no secrets): provenance next to the
# generated TS, and usable as INDEXER_OMEGA_DEPLOYMENTS=/repo/contracts/deployments/<chainId>/omega.json.
for j in contracts/deployments/*/omega.json contracts/deployments/*/xchain.json contracts/deployments/*/privacy.json; do
  [ -f "$j" ] || continue
  c=$(basename "$(dirname "$j")")
  case "$c" in *[!0-9]*) continue ;; esac
  mkdir -p "$dest/contracts/deployments/$c" && cp "$j" "$dest/contracts/deployments/$c/"
done
cp "$def/Dockerfile" "$def/railway.json" "$dest/"
# Railway's builder ignores what .gitignore ignores: keep the repo's rules (node_modules, .env, *.sqlite …).
cp .gitignore "$dest/.gitignore"
# Refuse to hand over anything that looks like a secret.
if find "$dest" \( -name '.env' -o -name '.env.*' -o -name '*.sqlite' -o -name '*.pem' -o -name '*.key' \) ! -name '*.example' | grep -q .; then
  echo "refusing: secret-like or database files in $dest" >&2
  exit 1
fi
echo "$dest"
