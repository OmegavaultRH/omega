# apps/ops — OMEGA operational console

Internal tool, not a user product and not deployed. Runs on `127.0.0.1:3400` only.

Read-only console. No fund movement, no keys, no note plaintext. Role management is a **view**; there are no
contract actions in this UI. The only write is the local incident status file, saved through the monitoring service.

## Run

```
pnpm dev:ops                         # vite on http://127.0.0.1:3400 (strict port)
pnpm --filter @omega/ops build       # production bundle in apps/ops/dist
```

Data sources (env, defaults shown):

| Var | Default | Used for |
| --- | --- | --- |
| `VITE_OPS_MONITOR_URL` | `http://127.0.0.1:3501` | `/ops/status`, `/ops/roles`, `/ops/diagnostics`, `/ops/incidents` (GET, PUT) |
| `VITE_OPS_API_URL` | `http://127.0.0.1:3500` | `/v1/health`, `/v1/status` |

Start `services/monitoring` and `services/api` first. If a service is down, each section shows
"Unreachable" with the exact URL tried. There is no sample or fallback data.

## Views

Service health + deployment/version and firing alerts · Chain RPC health (latency, finalized lag) · Indexer lag per
source · Jobs/queue · Failed settlement jobs · Reconciliation discrepancies · Incident status editor (add, edit,
update, resolve, public flag; PUT to monitoring) · Redacted error diagnostics · Role assignments (view only).

## Access

The passphrase screen is a **LOCAL DEV GATE and not security**. Viewing is gated in the browser only. The
passphrase stays in memory (never localStorage) and is sent only as `x-ops-passphrase` on incident saves, which the
local monitoring service checks. Production needs SSO/WebAuthn, least-privilege roles, audit logs and a separate
production access path: see `docs/runbooks/ops-access.md`.

## Design

Plain CSS in `src/ops.css` using the Graphite palette from `design/creative-direction.md` (graphite `#121313`,
silver ink `#E9E6DE`, amber `#F0B04A` for attention only). State is shown as shape + word, never colour alone.
The `@omega/design` tokens (`packages/design/src/styles/omega.css`) can replace these values. Types: `src/types.ts` re-exports `services/monitoring/src/types.ts` (type-only).

## Evidence (2026-12-14)

- `cd apps/ops && npx tsc -p . --noEmit` → 0 errors
- `pnpm --filter @omega/ops build` → built (index JS 239.5 kB, 73.3 kB gzip; CSS 3.4 kB)
- `vite` dev server served `/` on 127.0.0.1:3400 (HTTP 200) during a brief check
