# Status page

Status (2026-12-17): the public status page at `omegavault.tech/status` is live and reads the public API's
`/v1/health` and `/v1/status` every minute (`apps/docs/content/status/index.md` lists the hosted components).
`services/monitoring` generates `GET /public/status.json` from probes and the incidents file; this runbook describes
it.

## Data

- Components and health: from monitoring probes (RPC per chain, indexer lag, API, settlement jobs).
- Incidents: `MONITOR_INCIDENTS_PATH` (default `services/monitoring/data/incidents.json`), edited in the ops
  console incident editor. Only incidents with `public: true` appear on the public page.
- Schema: `StatusPage` / `Incident` in `services/monitoring/src/types.ts`.

## Who updates it

The incident lead (or delegate). In production the page must be hosted separately from the API, so it
stays up when the API is down.

## Writing updates

- Plain language, UTC timestamps, what is affected, what users should do (usually: nothing).
- State facts only. Do not speculate about cause in public until confirmed.
- Never include user addresses, transaction details that link a user to an incident, internal hostnames,
  keys or stack traces.
- Say "data may be delayed" for lag; say "data was wrong" when it was wrong, and what was corrected.

Template:

```
[Investigating] Transparency data delayed — 2026-12-14 10:05 UTC
The public API is serving data that is about 40 minutes behind the chain. On-chain funds are not affected.
Next update by 11:00 UTC.
```

## Status values

`investigating` → `identified` → `monitoring` → `resolved`. Impact: `none | minor | major | critical`.

## Cadence

| Severity | First update | Then |
| --- | --- | --- |
| SEV-1 | 30 min | every 60 min |
| SEV-2 | 60 min | every 2 h |
| SEV-3 | optional | on resolution |

## Checks before publishing

1. `curl -s http://127.0.0.1:3501/public/status.json | jq '.incidents[] | {title, status, public}'`
2. Re-read text for personal data.
3. Confirm component health matches what users see.
