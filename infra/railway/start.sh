#!/bin/sh
# OMEGA read-only API + indexer in one container, sharing the SQLite DB on the Railway volume at /data.
set -eu
export OMEGA_DB_PATH="${OMEGA_DB_PATH:-/data/omega.sqlite}"
# Token search directory saved next to the DB (restored on start; the API never writes the DB itself).
export TOKEN_SEARCH_SNAPSHOT_PATH="${TOKEN_SEARCH_SNAPSHOT_PATH:-$(dirname "$OMEGA_DB_PATH")/token-directory-4663.json}"
mkdir -p "$(dirname "$OMEGA_DB_PATH")"
cd /repo
node services/indexer/src/cli.ts watch &
IDX=$!
# The API never creates the DB (threat model G-R5): wait until the indexer has created it.
i=0; while [ ! -f "$OMEGA_DB_PATH" ] && [ $i -lt 300 ]; do sleep 1; i=$((i+1)); done
API_HOST=0.0.0.0 API_PORT="${PORT:-3500}" node services/api/src/main.ts &
API=$!
# Optional (SETTLEMENT_IN_API=true): compute reward-epoch snapshots into this DB so /v1/epochs shows them. DB-only,
# never signs; refuses to run while gated. The separate settlement cron service recomputes the same
# roots from its own index and compares them with /v1/epochs.
if [ "${SETTLEMENT_IN_API:-false}" = "true" ]; then
  ( while sleep "${SETTLEMENT_INTERVAL_S:-3600}"; do node services/settlement/src/cli.ts run >/dev/null 2>&1 || echo '{"msg":"settlement run skipped or failed (gated)"}'; done ) &
fi
while kill -0 $IDX 2>/dev/null && kill -0 $API 2>/dev/null; do sleep 5; done
echo '{"msg":"a process exited; restarting container"}'
kill $IDX $API 2>/dev/null || true
exit 1
