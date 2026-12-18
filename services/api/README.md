# @omega/api — public aggregate API v1

Status: **Live** at `https://api.omegavault.tech` (Railway). No wallet auth, no cookies. OpenAPI 3.1:
`services/api/openapi.json` (regenerate: `node services/api/scripts/write-openapi.ts`), served at `/v1/openapi.json`.

Endpoints: `/v1/health`, `/v1/status`, `/v1/meta`, `/v1/revenue/summary?chain=&period=&from=&to=`,
`/v1/revenue/receipts`, `/v1/allocations`, `/v1/buybacks`, `/v1/burns`, `/v1/team-ledger` (cursor pagination),
`/v1/epochs`, `/v1/rewards/epochs` (SDK shape), `/v1/epochs/:id[?include=full]`, `/v1/epochs/:id/proof/:address`
(no-store, address never logged), `/v1/contracts`, `/v1/hoodlock/stats`, `/v1/export/<dataset>.csv|.json`
(receipts, allocations, buybacks, burns, team-ledger, epochs, hoodlock-events).

Behaviour: zod-validated strict queries (unknown/duplicate params → 400), uniform error
`{ error: { code, message, requestId } }`, per-IP token bucket (429 + `Retry-After`), CORS for GET,
`Cache-Control` + `X-Data-Freshness`, CSV formula-injection guard, access log = method + route template + status
+ duration + request id only. Empty arrays when there is no data; no sample data path. `chainId` is accepted as an
alias of `chain` for `@omega/sdk` compatibility (responses validate against the SDK's zod schemas in tests).

Run: `OMEGA_DB_PATH=… pnpm dev:api` (127.0.0.1:3500; DB opened read-only).

Evidence (2026-12-14): `pnpm vitest run services/api` → 20 passed (real HTTP server on an ephemeral port). Smoke
against the live-indexed 4663 DB: `/v1/hoodlock/stats` → 842 locks / 391 withdrawals / 228 extensions / 45
transfers, indexed 0–137,490,532, lag 0; `/v1/revenue/summary` → `byAsset: []` (Omega was not deployed then). Since 2026-12-15 the core is deployed on 4663:
`/v1/contracts` lists the 19 deployed addresses from the deployments file and `/v1/fees` is `charged: true`.
