# Data retention and deletion

## Principle

Collect the minimum. The backend stores public chain data and operational metadata. It does not store user
accounts, emails, keys, notes, viewing keys, or IP addresses tied to queries.

| Data | Where | Retention | Notes |
| --- | --- | --- | --- |
| Indexed chain events, blocks, checkpoints | SQLite | indefinite | public chain data; rebuildable |
| Reorg log | SQLite `reorgs` | indefinite | audit trail of rollbacks |
| Job runs (indexer, settlement, reconciliation) | SQLite `job_runs` | 90 days | error text is redacted before storage |
| Discrepancies | SQLite | indefinite | shown publicly; part of the audit trail |
| Published snapshot bundles | `SETTLEMENT_OUT_DIR` + publication | indefinite | required to verify roots |
| Unpublished computation scratch | `SETTLEMENT_OUT_DIR` | 30 days | deterministic, recomputable |
| Incidents | incidents JSON | indefinite (public ones); internal notes 1 year | no personal data |
| API access logs | stdout | 14 days | method, route template, status, latency only. **No query addresses, no full query strings, no IPs stored** (IP is used in memory for rate limiting only) |
| Rate-limit buckets | memory | process lifetime | never persisted |
| Relayer jobs, replay store, ASP state | SQLite on the relayer volume (`/data/relayer.sqlite`; memory in anvil mode) | indefinite (replay protection needs it) | job status and nullifiers only; no recipient logging |
| Backups | encrypted storage | 14 days (DB), indefinite (bundles) | see backup-restore.md |

## Addresses

Lock-owner addresses appear in reward leaves because they are already public on HoodLock (reward-policy item
17). The API serves per-address proofs only on explicit request and the logger redacts the address segment of
`/v1/epochs/:id/proof/:address`. No cross-product correlation: privacy-pool activity is never joined with
eligibility or revenue data.

## Deletion

- Chain data cannot be deleted from the chain; we can stop serving it. Requests to remove an address from our
  API views are evaluated case by case (public bundles must stay reproducible).
- Logs and job runs: purged by age.

```sh
sqlite3 "$OMEGA_DB_PATH" "delete from job_runs where started_at < datetime('now','-90 days'); VACUUM;"
```

## Review

Review this table before each deployment and whenever a new data field is added to any service.
