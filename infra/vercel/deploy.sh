#!/usr/bin/env bash
# Rebuild and deploy the three static sites to Vercel (scope gambid). Run from the repo root.
# Requires: `vercel login` done once on this machine. No secrets in this file.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); OUT=${OUT:-$(mktemp -d)}
VITE_APP_URL=https://app.omegavault.tech VITE_API_URL=https://api.omegavault.tech/v1 pnpm --filter @omega/marketing build
pnpm --filter @omega/web build
pnpm --filter @omega/docs build
stage() { # project dist
  mkdir -p "$OUT/$1/.vercel"; rsync -a --delete --exclude .vercel "$2/" "$OUT/$1/"
  [ -f "$ROOT/infra/vercel/$1/vercel.json" ] && cp "$ROOT/infra/vercel/$1/vercel.json" "$OUT/$1/"
  # Vercel project ids stay off the repo: infra/vercel/<site>/project.json (ignored) or ~/.config/omega/vercel/<site>/.
  P="$ROOT/infra/vercel/$1/project.json"; [ -f "$P" ] || P="$HOME/.config/omega/vercel/$1/project.json"
  [ -f "$P" ] || { echo "missing Vercel project.json for $1 (run 'vercel link' or see infra/vercel/README)" >&2; exit 1; }
  cp "$P" "$OUT/$1/.vercel/project.json"
  (cd "$OUT/$1" && vercel deploy --prod --yes --scope gambid)
}
stage omega "$ROOT/apps/marketing/dist"
stage omega-app "$ROOT/apps/web/dist"
stage omega-docs "$ROOT/apps/docs/dist"
