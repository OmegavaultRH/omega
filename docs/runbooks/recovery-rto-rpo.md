# Recovery targets (RTO / RPO)

The targets below are planning targets (API, indexer and relayer run in production since 2026-12-14 / 2026-12-17).
RTO = time to restore service. RPO = data that may be lost.

The key fact: all chain-derived data can be rebuilt from Robinhood Chain. The only data that exists nowhere
else is offchain operational metadata (incidents, published snapshot bundles, job history).

| Component | RTO (proposed) | RPO (proposed) | Recovery method |
| --- | --- | --- | --- |
| Public API (`services/api`) | 1 h | 0 (stateless; reads DB) | Redeploy revision; point at latest DB copy |
| Indexer DB (chain-derived tables) | 4 h from snapshot; 24 h full rebuild | 0 (rebuild from chain) | Restore snapshot, then resume from checkpoint; or rebuild from `INDEXER_START_BLOCK` |
| Settlement snapshots (published bundles) | 4 h | 0 after publication | Bundles are published + hashed onchain (`snapshotHash`); keep copies in two locations; any can be recomputed from chain |
| Unpublished settlement work | n/a | up to one epoch run | Recompute; it is deterministic |
| Monitoring / status page | 1 h | incidents JSON: last backup (daily) | Redeploy; restore `incidents.json` |
| Ops console | 4 h | 0 | Static app; redeploy |
| Relayer + ASP (`relay.omegavault.tech`) | 1 h | replay store and ASP state: last volume backup | Redeploy; restore `/data/relayer.sqlite`. Users can always withdraw from their own wallet while it is down. The signer key is a Railway secret, never in a backup |

## Dependencies on recovery

- A dedicated RPC endpoint is needed to hit the 24 h full-rebuild target. On the public RPC at
  <= 5 req/s, a rebuild time depends on `eth_getLogs` range limits; measure it with the numbers from a live run.
- Root proposals must not happen while the indexer is recovering. Settlement refuses to run when the indexer
  checkpoint is behind the epoch end (finalized cutoff) — see [settlement-operations.md](settlement-operations.md).

## Recovery procedure (summary)

1. Declare an incident ([incident-triage.md](incident-triage.md)).
2. Restore DB from the newest verified backup ([backup-restore.md](backup-restore.md)) or start a rebuild.
3. Run the indexer to the finalized head; confirm reorg check passes.
4. Run reconciliation (`docs/settlement-policy.md` §5). Must be clean before settlement resumes.
5. Bring up API, then monitoring, then status page update.

## Testing

Quarterly (once deployed): restore the latest backup into a scratch path, run integrity checks, compare event
counts and checkpoint hashes with the live DB, and time the drill. Record the measured RTO in this file.
