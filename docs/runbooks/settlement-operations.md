# Settlement operations

Status (2026-12-18): the economics core (FeeCollector, RevenueRouter, buckets, RewardDistributor) is deployed on
4663 since 2026-12-15. Live settlement starts once the reward and settlement policies are approved, the `$LOCK`
buyback add-on (BuybackExecutor + BurnVerifier) is deployed and `$OMEGA` has launched. `SETTLEMENT_LIVE_GATED=true`
stays set until then.

References: `docs/reward-policy.md`, `docs/settlement-policy.md`, `contracts/README.md#economics`.

## Roles and keys

The settlement service **never signs**. It computes and proposes data. Onchain actions are performed by
separate role holders: keeper (`KEEPER_ROLE`, settles receipts and executes buybacks), root publisher
(`ROOT_PUBLISHER_ROLE`), guardian (`ROOT_GUARDIAN_ROLE`; intended to be a Safe distinct from the publisher). Today
the deployed roles are all held by the founder's single wallet. None of those keys are held by any service in this
repo.

## Weekly epoch (proposed defaults: origin 345600, length 7 days, UTC Monday 00:00)

1. **Wait** until `epochEnd + 1 hour` (reward-policy item 7) and until the indexer checkpoint (finalized cutoff)
   is past the first block with timestamp >= `epochEnd`.
2. **Reconcile** (below). Must be clean.
3. **Compute**: run the settlement job for the epoch. It reads indexed HoodLock events, filters
   `token == SETTLEMENT_OMEGA_TOKEN`, computes time-weighted weights (amount x seconds, ends at
   `min(unlockTime, withdrawal)`, ownership transfers split weight, extensions prospective), reads per-asset
   `EpochFunded` totals, allocates `floor(funding x weight / total)`, builds the Merkle tree and writes a
   snapshot JSON to `SETTLEMENT_OUT_DIR`.
4. **Verify reproducibility**: run it again on a different machine or a fresh DB rebuilt from chain; the root
   and snapshot hash must match byte for byte.
5. **Publish** the bundle (inputs, block range and hashes, code version hash, weights, leaves, proofs, root).
6. **Propose** (publisher, separate key): `proposeRoot(epoch, root, totalEligibleWeight, snapshotHash)`.
   Zero eligible weight → root 0, weight 0; after activation anyone calls `retainZeroEligible`.
7. **Challenge window** (proposed 2 days): anyone may recompute. Guardian vetoes if it does not reproduce
   ([rollback.md](rollback.md#reward-root)).
8. **Claims open** after activation. Failed claims (recipient rejects transfer) revert and can be retried.

## Reconciliation (daily and before every proposal)

Run the reconciliation job; it implements `docs/settlement-policy.md` §5 checks 1–9, comparing contract views at
a finalized block with indexed event totals, and writes discrepancies (visible in the ops console and the public
Transparency product). Any discrepancy:

1. Do not propose a root. 2. Open an incident. 3. If it is an accounting mismatch in contracts, the pauser pauses
intake (`FeeCollector.pause`). 4. Resolve, re-run, record the explanation.

## Receipt settlement (keeper, hourly)

Fees collected on Base reach this chain through the Across fee forwarder and arrive in the payments sink. See
[base-fee-keeper.md](base-fee-keeper.md).

Batches of <= 256 receipts per asset, older than `SETTLEMENT_DELAY` (1 h). Failure handling per
`docs/settlement-policy.md` §2: rebuild the batch from indexer state on `SettlementTooEarly` /
`ReceiptNotReceived` / `AssetMismatch`; on `BackingShortfall` / `ReleaseMismatch` stop settling that asset and
open an incident.

## Buyback planning (40% bucket)

The buyback planner only **proposes**: amount per asset within `maxBatchIn`, slippage <= policy, quote TTL <= 5 min,
min out. It does not sign. A human/keeper reviews and executes. Failures follow the table in
`docs/settlement-policy.md` §3 (backoff 15 min → 6 h, halve batch after 2 failures, alert after 3). Funds
stay reserved when no market is available.

## Late fees and delayed settlement

Fees fund the epoch current at settlement time (item 13); closed epochs never change. A late settlement only
shifts which epoch is funded.

## Local rehearsal (anvil only)

The services e2e script starts anvil on a random port, deploys `contracts/script/DeployEconomicsLocal.s.sol`
with anvil's default dev key, generates fees and locks, indexes, settles, publishes a root, claims with a proof,
and confirms a second claim fails. See `services/settlement` README for the exact command.
