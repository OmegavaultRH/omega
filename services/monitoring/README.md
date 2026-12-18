# @omega/monitoring

Maturity: **local implementation**. Produces the ops status JSON consumed by `apps/ops`, evaluates
`alert-rules.json`, and generates public status-page data. Binds 127.0.0.1 only.

- Probes: RPC (chain id check, latency, latest/finalized, finalized lag), indexer lag/freshness/reorgs per source,
  job runs (failures in 24 h, last error — redacted), failed settlement jobs, open reconciliation discrepancies.
- Roles VIEW: current holders reconstructed from indexed `RoleGranted`/`RoleRevoked`. No actions exist.
- Incidents: `data/incidents.json`; `PUT /ops/incidents` behind a LOCAL DEV passphrase gate (`OPS_DEV_PASSPHRASE`,
  disabled when unset); public text containing addresses/hashes is rejected. `/public/status.json` = public incidents
  + component health.
- Contract: `src/types.ts`. Commands: `node src/cli.ts serve|status|statuspage`.

Evidence (2026-12-14): `pnpm vitest run services/monitoring` → 9 passed. Smoke against the live-indexed DB:
4663 RPC ok (latency ~331 ms, finalized lag 9,846 blocks / 1,059 s), indexer lag 0, overall `ok`.
