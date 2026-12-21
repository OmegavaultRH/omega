#!/bin/sh
# Hosted Omega MCP server. Listens on Railway's $PORT on all interfaces. Stateless: no volume, no key, no secret
# (OMEGA_RPC_URL may be a keyed RPC URL; then it is set from stdin and never printed). The service refuses to start if
# any agent signer variable (OMEGA_AGENT_SIGNER, OMEGA_AGENT_PASSPHRASE, OMEGA_AGENT_KEYSTORE_DIR) is set.
set -eu
export MCP_HTTP_HOST="${MCP_HTTP_HOST:-::}"
export MCP_HTTP_PORT="${PORT:-${MCP_HTTP_PORT:-3700}}"
cd /repo
exec node services/mcp-http/src/main.ts
