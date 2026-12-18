#!/bin/sh
# OMEGA privacy relay. Listens on Railway's $PORT on all interfaces; replay store + ASP state on the volume (/data).
# Secrets (RELAYER_SIGNER_KEY, optional RELAYER_ASP_KEY / RELAYER_ALERT_WEBHOOK_URL / keyed RELAYER_RPC_URL) are Railway
# variables set by the founder via stdin; this script never prints the environment. The service reads the key once,
# removes it from its environment and refuses to start unless its address equals RELAYER_PROCESSOR.
set -eu
export RELAYER_MODE="${RELAYER_MODE:-live}"
export RELAYER_HOST="${RELAYER_HOST:-::}"
export RELAYER_PORT="${PORT:-${RELAYER_PORT:-3502}}"
export RELAYER_DB_PATH="${RELAYER_DB_PATH:-/data/relayer.sqlite}"
# Pools and adapters come from the privacy add-on's deployments file (contracts/deployments/<chain>/privacy.json, staged
# by stage.sh): the core omega.json has no pools. Its `transactions` give the ASP's first block.
dep_dir="/repo/contracts/deployments/${RELAYER_CHAIN_ID:-4663}"
if [ -z "${RELAYER_DEPLOYMENT_FILE:-}" ]; then
  if [ -f "$dep_dir/privacy.json" ]; then RELAYER_DEPLOYMENT_FILE="$dep_dir/privacy.json"; else RELAYER_DEPLOYMENT_FILE="$dep_dir/omega.json"; fi
fi
export RELAYER_DEPLOYMENT_FILE
mkdir -p "$(dirname "$RELAYER_DB_PATH")"
cd /repo
exec node services/relayer/src/main.ts
