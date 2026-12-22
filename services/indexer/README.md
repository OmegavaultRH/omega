# @omega/indexer

Maturity: **local implementation**. HoodLock indexing is **Live** against Robinhood Chain 4663 (read-only).
Omega's core contracts are deployed on 4663 (2026-12-15, `contracts/deployments/4663/omega.json`); with
`INDEXER_OMEGA_DEPLOYMENTS=auto` the indexer reads them from the generated `@omega/chain` loader, starting at the first
deployment block (138,842,158). Zero addresses in the file (deferred buyback / burn / privacy parts) are skipped.

Deterministic, idempotent, reorg-aware ingestion of contract logs into SQLite (`node:sqlite`).

| Property | How |
| --- | --- |
| Event key | `(chainId, blockHash, txHash, logIndex)`, `INSERT OR IGNORE` — re-reading any range is harmless |
| Cutoff | `finalized` block tag (default) or `latest − confirmations`; never reads past it |
| Reorgs | parent-hash check of the first new block vs the stored header of the previous one, plus "highest stored header still canonical"; walk back within `INDEXER_REORG_WINDOW` (128) to the common ancestor; one-transaction rollback of events, headers, checkpoints; affected settlement snapshots marked `superseded`; deeper reorgs stop the indexer (`deep_reorg`) instead of guessing |
| Checkpoints | advance only after a page (logs + headers) commits atomically → no gaps |
| RPC | token bucket (`INDEXER_MAX_RPS`, default 4), equal-jitter exponential backoff on 429/timeouts/5xx, `range_too_large` halves the page (or adopts the provider's stated limit), success doubles it up to `INDEXER_MAX_PAGE_SIZE` |
| Backfill | adding a source with an earlier start block pulls its checkpoint back; duplicates are ignored |
| Timestamps | fetched from block headers. Robinhood Chain's public RPC returns `blockTimestamp: "0x0"` in `eth_getLogs` (observed 2026-12-14), so log timestamps are not trusted |
| Storage | migrations in `src/db.ts`; tables `sources, checkpoints, blocks, events, reorgs, job_runs` (+ settlement tables) |

ABIs: HoodLock from `@omega/chain`; economics events from `contracts/out` via `node scripts/gen-abi.mjs`
(generated `src/abi/economics.ts`, with source hashes); agent wallet events in `src/abi/agents.ts` (hand-written,
checked against `contracts/src/agents` by `agents.test.ts`).

Agent wallets (`INDEXER_INDEX_AGENT_WALLETS`, default `true`): the agent wallet factories of the deployments file
(`agentWalletFactory`, `agentWalletFactoryV2`; each from its own deployment block) and, like vaults, every v2 wallet a
v2 factory created, from its creation block (discovered from `WalletCreated`, backfilled on the next run): `Proposed`,
`ProposalApproved`, `ProposalRejected`, `ProposalCancelled`, `NoteSet`, `NoteUsed`. Source kind `agents`. Nothing is
indexed for the v2 wallets until the v2 factory is in the deployments file. Served by `/v1/agent-wallets/*`
(services/api). Uses the instance's own `INDEXER_RPC_URL`; on Base that has to be a provider that answers
`eth_getLogs` (the public `mainnet.base.org` does not).

## Commands

```sh
pnpm --filter @omega/indexer index                 # one bounded run (env: infra/env/indexer.env.example)
node services/indexer/src/cli.ts watch             # loop
node services/indexer/src/cli.ts status            # DB summary, no RPC
node services/indexer/src/cli.ts rollback <block>  # operator recovery
```

## Evidence (2026-12-14)

- `pnpm vitest run services/indexer` → 21 passed (finalized cutoff, idempotency, decode, timestamps incl. the
  `0x0` case, wrong chain refusal, bounded runs + resume, backfill, page-size adaptation, 429 backoff, give-up with
  redacted job error, error classification, token bucket, 4 reorg cases, deployment-block search, redaction).
- **Live, read-only, chain 4663** (public RPC, `INDEXER_MAX_RPS=3`):
  `INDEXER_CHAIN_ID=4663 INDEXER_START_BLOCK=0 INDEXER_PAGE_SIZE=2000000 INDEXER_MAX_PAGE_SIZE=20000000 node src/cli.ts once`
  - range scanned: blocks **0 → 137,480,076** (finalized tag), 17 `eth_getLogs` pages; the RPC stated a
    10,000,000-block limit and the indexer adopted it
  - **1,507 HoodLock events**: 842 `Locked` (ids 0–841; onchain `totalLocks()` = 842), 391 `Withdrawn`,
    228 `Extended`, 45 `LockOwnershipTransferred`, 1 `FeeChanged`; 0 undecoded, 0 reorgs
  - first event block 4,609,892 (2026-07-08T19:32:11Z), last 137,255,250 (2026-12-13T18:17:38Z)
  - 1,554 RPC requests in ~9.5 min, 12 HTTP 429s absorbed by backoff
  - incremental re-run: 137,480,077 → 137,490,532 in 1 page, 7 requests, 0 new events
  - integrity: replaying all events gives 0 orphan events (every withdraw/extend/transfer has a prior `Locked`);
    spot check of `getLock(0|400|841)` matches the replayed owner/amount/unlockTime
  - not available on the public RPC: historical state (`eth_getCode` at old blocks fails), so the deployment block
    could not be binary-searched; the scan starts at 0 instead (cheap at 10M blocks/page).
- Local anvil: see `services/settlement/e2e` (`pnpm e2e:economics`).
