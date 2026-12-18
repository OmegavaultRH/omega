#!/bin/sh
# OMEGA settlement job (Railway cron, hourly). Never signs or sends a transaction.
# 1. catches up its OWN copy of the indexed data on its own volume (/data): an independent recomputation, not the
#    API's database (Railway volumes are per service);
# 2. computes reward epochs (skipped while gated: SETTLEMENT_LIVE_GATED, $OMEGA, RewardDistributor),
#    reconciles contract views against indexed events once Omega is deployed, and compares its roots with the public
#    API (SETTLEMENT_API_URL). One JSON summary line; exit 2 = discrepancies, 3 = root mismatch, 1 = error.
set -eu
export OMEGA_DB_PATH="${OMEGA_DB_PATH:-/data/omega.sqlite}"
export SETTLEMENT_OUT_DIR="${SETTLEMENT_OUT_DIR:-/data/snapshots}"
mkdir -p "$(dirname "$OMEGA_DB_PATH")" "$SETTLEMENT_OUT_DIR"
cd /repo
node services/indexer/src/cli.ts once >/dev/null
exec node services/settlement/src/cli.ts cron
