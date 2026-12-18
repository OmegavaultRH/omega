#!/bin/sh
# OMEGA trusted-setup ceremony service (contracts/circuits/ceremony/host.mjs). Listens on Railway's $PORT.
# The ceremony directory and the public bundle live on the volume (default /data); on the first start with an empty
# volume the service initialises the ceremony (circom + snarkjs, about 30 s). CEREMONY_ADMIN_TOKEN is a Railway
# secret variable set by the founder from stdin (never in files or chat): see infra/railway/README.md "Ceremony".
# Also used by the local E2E (apps/web/e2e/ceremony-hosted.mjs) with CEREMONY_DATA pointing at a temp directory.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
circuits=$(cd "$here/../../../contracts/circuits" && pwd)
data="${CEREMONY_DATA:-/data}"
export CEREMONY_DIR="${CEREMONY_DIR:-$data/ceremony}"
export CEREMONY_PUBLIC_DIR="${CEREMONY_PUBLIC_DIR:-$data/public}"
if [ -z "${CEREMONY_PUBLIC_URL:-}" ] && [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then
  export CEREMONY_PUBLIC_URL="https://$RAILWAY_PUBLIC_DOMAIN"
fi
mkdir -p "$CEREMONY_DIR" "$CEREMONY_PUBLIC_DIR"
cd "$circuits"
exec node ceremony/host.mjs
