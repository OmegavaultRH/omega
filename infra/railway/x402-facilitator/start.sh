#!/bin/sh
# Omega x402 facilitator. Listens on Railway's $PORT on all interfaces. Needs X402_FACILITATOR_PRIVATE_KEY (a secret,
# set from stdin) unless X402_VERIFY_ONLY=1, and X402_CONSUMED_STORE_PATH on the /data volume so used direct-transfer
# hashes survive restarts. Never prints the key or RPC URLs.
set -eu
export X402_HOST="${X402_HOST:-::}"
export X402_PORT="${PORT:-${X402_PORT:-3800}}"
cd /repo
exec node services/x402-facilitator/src/main.ts
