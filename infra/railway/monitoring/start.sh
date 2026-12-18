#!/bin/sh
# OMEGA monitoring (internal). Its own indexer on its own volume (ideally against a different RPC provider than the
# API's, so it watches the chain independently) + the monitoring server on the Railway private network.
# No public domain: /ops/* has no authentication. Only GET /health answers any Host header.
set -eu
export OMEGA_DB_PATH="${OMEGA_DB_PATH:-/data/omega.sqlite}"
export MONITOR_INCIDENTS_PATH="${MONITOR_INCIDENTS_PATH:-/data/incidents.json}"
export MONITOR_HOST="${MONITOR_HOST:-::}"
export MONITOR_PORT="${PORT:-${MONITOR_PORT:-3501}}"
export MONITOR_ALLOWED_HOSTS="${MONITOR_ALLOWED_HOSTS:-${RAILWAY_PRIVATE_DOMAIN:-}}"
mkdir -p "$(dirname "$OMEGA_DB_PATH")"
[ -f "$MONITOR_INCIDENTS_PATH" ] || echo '{"items":[]}' > "$MONITOR_INCIDENTS_PATH"
cd /repo
node services/indexer/src/cli.ts watch &
IDX=$!
i=0; while [ ! -f "$OMEGA_DB_PATH" ] && [ $i -lt 300 ]; do sleep 1; i=$((i+1)); done
node services/monitoring/src/cli.ts serve &
MON=$!
while kill -0 $IDX 2>/dev/null && kill -0 $MON 2>/dev/null; do sleep 5; done
echo '{"msg":"a process exited; restarting container"}'
kill $IDX $MON 2>/dev/null || true
exit 1
