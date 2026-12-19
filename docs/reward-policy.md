# Reward policy — eligible `$OMEGA` lockers (50% bucket)

**Status: approved by the founder on 2026-12-19** (all 16 defaults below). Changes apply prospectively only (to epochs that
have not started). Nothing here promises any return; rewards depend entirely on Omega's actual earnings
and may be zero.

Contracts: `contracts/src/economics/RewardDistributor.sol`, `HoodLockEligibilityAdapter.sol`.
HoodLock locker: `RobinhoodLocker` at `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` on chain 4663
(read-only; Omega never modifies it).

## What is fixed (not a policy choice)

- 50% of Omega's own platform earnings, per asset, funds lockers (`REWARDS_BPS = 5000`, constant).
- Eligibility means `$OMEGA` **locked on HoodLock**, not held in a wallet.
- Rewards are never diverted to the team. A zero-eligible epoch retains its funds.
- Roots are published after an epoch closes, with a public challenge window. This is a centrally
  computed snapshot with a dispute window — it is **not** trustless.

## Policy items

Each item: options, recommendation, and where it lives in code. "Constructor" means fixed per
deployment; changing it means deploying a new distributor for future epochs.

### 1. Epoch definition
- Options: (a) UTC weekly, Monday 00:00; (b) UTC weekly, another weekday/hour; (c) daily; (d) other length.
- **Recommendation (proposed default): (a)** — `epochOrigin = 345600` (1970-01-05T00:00:00Z),
  `epochLength = 7 days`.
- Code: `RewardDistributor` constructor params `epochOrigin`, `epochLength` (immutable; validated:
  length ≥ 1 day and whole hours, origin hour-aligned). The default appears only in
  `script/DeployEconomicsLocal.s.sol`, the test fixture and this document. Non-default configurations
  are tested (`test_nonDefaultEpochConfig_*`).

### 2. Time-weighting
- Options: (a) time-weighted eligible balance over the epoch (amount × seconds eligible);
  (b) end-of-epoch snapshot; (c) minimum balance over the epoch.
- **Recommendation: (a).** Snapshot-only (b) is gameable by locking just before the boundary; (c)
  over-penalises users who add mid-epoch.
- Code: offchain (rewards service). Weight(account, epoch) = Σ amount × seconds where the lock is
  eligible and owned by the account, clipped to `[epochStart, epochEnd)`. Method documented in
  `HoodLockEligibilityAdapter` NatSpec (event reconstruction).

### 3. Minimum lock duration
- Options: (a) none; (b) lock must have ≥ N days remaining at some point in the epoch; (c) ≥ N days total lock length.
- **Recommendation: (a) none** for launch; time-weighting already scales rewards with time locked.
  Revisit if short churn locks become an issue.
- Code: offchain filter; nothing onchain to change.

### 4. Lock-duration multipliers
- Options: (a) none (1×); (b) tiered multipliers by remaining duration.
- **Recommendation: (a) none.** Multipliers add complexity, are hard to verify publicly and can read
  as a yield promise. Revisit only with a published formula.
- Code: offchain.

### 5. Lock past `unlockTime` but not withdrawn
- Context: HoodLock keeps tokens in the locker after `unlockTime` until the owner calls `withdraw`.
  Such a lock is no longer *locked* (the owner can exit at any moment).
- Options: (a) ineligible from `unlockTime` onward; (b) eligible until withdrawn.
- **Recommendation: (a) ineligible.** The reward is for committed lock time; (b) would pay for
  liquidity the owner can pull instantly. Users can keep earning by calling `extend` before expiry.
- Code: `HoodLockEligibilityAdapter.eligibleAmount` requires `unlockTime > block.timestamp`
  (tested in `HoodLockIntegration.t.sol`); the offchain weight ends each interval at
  `min(unlockTime, withdrawal time)`.

### 6. Extensions and ownership transfers
- Options for `Extended`: (a) prospective — counts from the extension's block time; (b) retroactive.
- **Recommendation: (a) prospective.**
- Ownership transfer (`LockOwnershipTransferred`): weight moves to the new owner from the transfer's
  block time. `locksByOwner` is not pruned on transfer, so the indexer must use `locks(id).owner`
  (the adapter does this and dedupes repeated ids).

### 7. Cutoff and finality
- Options: (a) epoch closes exactly at `epochEnd`; snapshot uses blocks with timestamp < epochEnd;
  (b) a grace buffer.
- **Recommendation: (a)**, computed only from blocks at or below a finality depth (see item 11), and
  proposed no earlier than `epochEnd + 1 hour`.
- Code: `proposeRoot` refuses open epochs.

### 8. Payout asset
- Options: (a) pay in the asset the fee was earned in (per-asset epochs); (b) convert to one asset.
- **Recommendation: (a).** No implicit conversion, no swap risk, no pricing source; matches per-asset
  accounting. A root can carry leaves for several assets.
- Code: funding is per `(epoch, asset)`; leaves bind `asset`; `FLAG_REWARD_PAYOUT` in the registry.

### 9. Push vs claim
- Options: (a) Merkle claim (pull); (b) batch push; (c) hybrid (claim plus optional keeper push).
- **Recommendation: (a) claim.** Scales without gas limits; a failed transfer (e.g. a contract that
  rejects ETH) reverts only that claim, which can be retried later (tested). Anyone may submit a claim
  on behalf of an account; funds always go to the account in the leaf.
- Code: `RewardDistributor.claim`.

### 10. Unclaimed rewards / expiry
- Options: (a) no expiry, retained indefinitely; (b) expire after N days into the `retained` ledger;
  (c) expire into the next epoch.
- **Approved: (a) "retained, no expiry".** If an expiry is later approved,
  ≥ 90 days, applied only to roots proposed after the change, and expired amounts go to `retained`
  (never to the team).
- Code: explicit constructor param `initialUnclaimedExpiry` (0 = none), `setUnclaimedExpiry`
  (prospective; copied into each root at proposal time), `expireUnclaimed`.

### 11. Zero eligible supply
- Options: (a) retain in a "retained pending policy" ledger; (b) roll automatically into the next epoch.
- **Recommendation: (a)**, then re-allocate by an explicit, logged policy-admin action
  (`reallocateRetained`, current or future epoch only, same distributor and asset).
- Code: root = 0 with weight 0 → `retainZeroEligible`. Never to the team (tested).

### 12. Chain reorgs
- Options: (a) fixed finality depth; (b) wait for L1 batch posting/finality of the Orbit chain.
- **Recommendation: (b)** where measurable, else (a) with a conservative depth; snapshot block number
  and block hash recorded in the published bundle. On reorg before proposal: recompute from the last
  finalized checkpoint. On a detected mismatch after proposal: guardian vetoes within the window and
  the corrected root is re-proposed.
- Code: challenge window (constructor, 1–14 days; proposed default 2 days) and `vetoRoot`.

### 13. Late fees
- Options: (a) fees fund the epoch **current at settlement time**; (b) fees fund the epoch in which the
  receipt was received (re-opening closed epochs).
- **Recommendation: (a).** Closed epochs never change, so a published root can never become
  under-funded or need revision. A fee received in the last minutes of an epoch and settled after it
  closes funds the next epoch (tested in `test_lateFees_afterEpochClose_fundNextEpoch`).
- Code: `RewardDistributor._onCredit` uses `currentEpoch()`.

### 14. Delayed settlement
- Settlement is permissionless once a receipt is past `SETTLEMENT_DELAY` (refund window, proposed
  1 hour). A keeper settles at least hourly; anyone else can if it stalls. Delay only shifts which epoch
  is funded (item 13); no amount is lost.

### 15. Rounding
- Per-user amounts are `floor(epochFunding × weight / totalWeight)`; the remainder (< number of
  recipients, in base units) stays in the epoch and is treated like unclaimed rewards (item 10).

### 16. Snapshot publication and dispute process
- For each epoch the service publishes, before or with `proposeRoot`: the code version (commit),
  block range and block hashes, the full list of lock ids and events consumed, per-account weights,
  per-asset funding read from `EpochFunded`, every leaf and proof, and the root. `snapshotHash` in the
  root commits to that bundle.
- Anyone can recompute the root during the challenge window. Disputes go to a public channel; the
  guardian vetoes a root that does not reproduce. Guardian and publisher must be different keys.
- Recommendation: challenge window 2 days; guardian a multisig distinct from the publisher.

### 17. Privacy
- Leaves contain lock-owner addresses that are already public on HoodLock. No privacy-pool activity is
  ever used for eligibility. Wallet-specific reward views are shown only on request.

## Approval checklist

| # | Item | Proposed default | Approved |
| --- | --- | --- | --- |
| 1 | Epoch | UTC weekly, Monday 00:00 | ✓ 2026-12-19 |
| 2 | Time-weighting | amount × seconds eligible | ✓ 2026-12-19 |
| 3 | Minimum duration | none | ✓ 2026-12-19 |
| 4 | Multipliers | none | ✓ 2026-12-19 |
| 5 | Past-unlock, not withdrawn | ineligible | ✓ 2026-12-19 |
| 6 | Extend / transfer | prospective; current owner | ✓ 2026-12-19 |
| 7 | Cutoff | exact `epochEnd`, finalized blocks only | ✓ 2026-12-19 |
| 8 | Payout asset | same asset as earned | ✓ 2026-12-19 |
| 9 | Push vs claim | Merkle claim | ✓ 2026-12-19 |
| 10 | Unclaimed expiry | retained, no expiry | ✓ 2026-12-19 |
| 11 | Zero eligible supply | retained pending policy | ✓ 2026-12-19 |
| 12 | Reorgs | finality-based snapshot + veto window | ✓ 2026-12-19 |
| 13 | Late fees | fund epoch current at settlement | ✓ 2026-12-19 |
| 14 | Delayed settlement | permissionless after 1 h | ✓ 2026-12-19 |
| 15 | Rounding | floor; remainder stays in epoch | ✓ 2026-12-19 |
| 16 | Dispute process | public bundle, 2-day window, guardian veto | ✓ 2026-12-19 |
