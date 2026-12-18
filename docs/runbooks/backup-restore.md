# Backup and restore

## What is stored

One SQLite file (`OMEGA_DB_PATH`, default `./data/omega.sqlite`, via `node:sqlite`):
indexed events, blocks window, checkpoints, reorg log, job runs, epochs/snapshots, discrepancies. Plus:
- `SETTLEMENT_OUT_DIR` — published snapshot bundles (JSON);
- `MONITOR_INCIDENTS_PATH` — incidents JSON.

Chain-derived tables can always be rebuilt from chain; backups exist to shorten recovery, not because data
would otherwise be lost. Snapshot bundles and incidents are the only offchain records worth protecting.

## Backup

Consistent online copy (safe while the indexer runs; SQLite WAL mode):

```sh
mkdir -p backups
sqlite3 "$OMEGA_DB_PATH" "VACUUM INTO 'backups/omega-$(date -u +%Y%m%dT%H%M%SZ).sqlite'"
# or
sqlite3 "$OMEGA_DB_PATH" ".backup 'backups/omega-$(date -u +%Y%m%dT%H%M%SZ).sqlite'"
tar czf backups/bundles-$(date -u +%Y%m%d).tgz "$SETTLEMENT_OUT_DIR" "$MONITOR_INCIDENTS_PATH"
shasum -a 256 backups/* > backups/SHA256SUMS
```

Do not copy the `.sqlite` file with `cp` while a writer is active (WAL pages may be missing).

Schedule (proposed, production): DB every 6 h, retained 14 days; bundles + incidents daily and on every
publication, retained indefinitely. Backups encrypted at rest (managed storage encryption or `age`), stored in a
second location. Backups contain only public chain data and public bundles; still treat them as internal.

## Integrity checks (run on every backup)

```sh
sqlite3 backups/omega-XXXX.sqlite 'PRAGMA integrity_check;'          # expect: ok
sqlite3 backups/omega-XXXX.sqlite 'select count(*) from events;'
sqlite3 backups/omega-XXXX.sqlite 'select * from checkpoints;'
```

Compare the checkpoint block hash with the chain (`cast block <n> --rpc-url ...`, read-only). A mismatch means
the backup contains a reorged branch: restore it, then let the indexer's reorg check roll it back.

## Restore

1. Stop indexer, settlement, API.
2. `shasum -a 256 -c backups/SHA256SUMS`.
3. Copy the backup to `OMEGA_DB_PATH` (keep the broken file aside for analysis).
4. `sqlite3 "$OMEGA_DB_PATH" 'PRAGMA integrity_check;'`
5. Start the indexer; it runs migrations forward (never backward), checks the reorg window and resumes from the
   checkpoint.
6. Run reconciliation; start API; confirm `/v1/status` freshness.

If no backup is usable: delete the DB and rebuild from `INDEXER_START_BLOCK` (see
[recovery-rto-rpo.md](recovery-rto-rpo.md)).

## Drill

Quarterly restore into a scratch path, timed, results recorded in recovery-rto-rpo.md.
