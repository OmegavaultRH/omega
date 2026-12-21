# @omega/mcp-http — hosted MCP server

Status: built and tested, **not deployed**. Target: `https://mcp.omegavault.tech/mcp` (Railway service `mcp-http`;
steps in `infra/railway/README.md`, "Hosted MCP server").

The tools of `@omega/mcp` over MCP Streamable HTTP, for MCP clients that connect to remote servers. Stateless (a fresh
MCP server per request, no sessions, JSON responses). It registers **only the read and unsigned-build tools**
(`UNSIGNED_TOOL_NAMES`, 18): the two signing tools are never registered, the tools object it calls refuses them
(`hostedTools`), the tools get an empty environment (no signer settings are read), and `main.ts` refuses to start when
`OMEGA_AGENT_SIGNER`, `OMEGA_AGENT_PASSPHRASE` or `OMEGA_AGENT_KEYSTORE_DIR` is set.

Endpoints: `POST /mcp` (one JSON-RPC message), `OPTIONS /mcp` (CORS preflight, allowlisted origins only),
`GET /health` (no data, any Host), `GET /` (what this is). Everything else 404; other methods on `/mcp` 405.

Bounds: body size (413, also for chunked bodies), batches refused (400), `Content-Type: application/json` (415),
per-client token bucket with a higher cost for `tools/call` (429 + `Retry-After`), requests and tool calls in flight
(503 + `Retry-After`), a timeout per tool call, header/request timeouts, Host allowlist (421), browser `Origin` not
allowlisted (403), `nosniff`, `no-store`, `no-referrer`. Rate-limit key: the socket peer, or `MCP_CLIENT_IP_HEADER`
when the edge overwrites it (same rules as `services/api`).

Access log: method, route, status, duration, request id, JSON-RPC method (known names, else `other`) and tool name
(known names, else `unknown`). Never bodies, arguments, results, addresses, IPs or user agents.

Run: `pnpm --filter @omega/mcp-http start` (127.0.0.1:3700; env: `infra/railway/env/mcp-http.env.example`).
Tests: `pnpm vitest run services/mcp-http` (`server.test.ts` with an MCP client, `redteam.test.ts`).
