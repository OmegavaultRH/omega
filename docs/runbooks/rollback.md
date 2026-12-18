# Rollback

The indexer rollback path is implemented and tested.

Three different things can be "rolled back". They have different rules.

## 1. Service release (api, indexer, settlement, monitoring, relayer, ops)

Services are stateless code over a SQLite file. A release is a git revision.

1. Stop the affected service.
2. Check out the previous known-good revision (recorded in the release notes).
3. `pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`.
4. If the bad release ran a DB migration: restore the pre-release snapshot (see
   [backup-restore.md](backup-restore.md)) or rebuild the index from chain (below). Migrations are forward-only;
   we do not write down-migrations.
5. Start the service, confirm `GET /v1/health` and `GET /v1/status` (API) and the ops status are green.

Settlement output from a bad release must be discarded, never proposed. Snapshots record a code version hash,
so outputs from the bad revision can be identified.

## 2. Indexer data

The chain is the source of truth. The indexer:

- only ingests up to the `finalized` block by default (`INDEXER_CUTOFF=finalized`);
- checks the stored parent hash over the last `INDEXER_REORG_WINDOW` blocks on every run;
- on mismatch, finds the common ancestor, deletes events and blocks above it, rewinds the checkpoint, records
  a row in `reorgs`, and re-ingests.

Manual rollback to a block `N` (e.g. after a bad decoder release):

```sh
# stop the indexer first
sqlite3 "$OMEGA_DB_PATH" "VACUUM INTO 'backup-before-rollback.sqlite';"
# preferred: INDEXER_CHAIN_ID=<chain> OMEGA_DB_PATH=... node services/indexer/src/cli.ts rollback N
# (also marks affected epoch snapshots superseded and records the event in `reorgs`). Raw SQL equivalent:
sqlite3 "$OMEGA_DB_PATH" "begin; delete from events where block_number > N; delete from blocks where number > N; update checkpoints set block_number = N, block_hash = (select hash from blocks where number = N); update epoch_snapshots set status = 'superseded' where to_block > N; commit;"
pnpm --filter @omega/indexer index
```

Full rebuild: delete the DB (keep a copy), run the indexer from `INDEXER_START_BLOCK`. On the public RPC this is
slow on purpose (`INDEXER_MAX_RPS` <= 5); budget time per [cost-drivers.md](cost-drivers.md).

## 3. Reward root

A proposed root cannot be edited. Before activation (challenge window, proposed 2 days):

1. Recompute the snapshot from the recorded block range with the recorded code version.
2. If it does not reproduce, the guardian (intended to be a Safe distinct from the publisher; today the founder's
   wallet holds this role) calls
   `RewardDistributor.vetoRoot(epoch, reasonHash)`.
3. Fix the cause, recompute, publish the corrected bundle, re-propose (`proposeRoot`).

After activation a root is immutable. Claims are still capped by actual epoch funding per asset, so an
over-allocating root cannot pay out more than the epoch holds. Any shortfall or excess is handled by an explicit,
logged policy action and a public incident — never by moving funds outside the contracts.

## 4. What cannot be rolled back

- Onchain transactions (fee intake, settlement, buybacks, burns, claims).
- Revenue shares (constants, no setter).
- Published snapshots: a superseded snapshot stays published and is marked superseded.

Today none of the onchain steps exist outside anvil.
