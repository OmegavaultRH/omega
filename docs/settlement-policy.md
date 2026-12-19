# Settlement policy — fee intake, settlement, buyback and reconciliation

**Status: approved 2026-12-19.** The FeeCollector, RevenueRouter and its three buckets are deployed on Robinhood Chain 4663
(2026-12-15) and fees collect now. On-chain settlement is open since 19 Dec 2026, when the `$LOCK` buyback add-on (buyback
executor and burn verifier) was bound to the buyback reserve.
Contracts: `contracts/src/economics/`. See `contracts/README.md#economics` for architecture.

## 1. What may be deposited (product adapters)

A product fee adapter is the only address allowed to call `FeeCollector.collect` for its `productId`.
Each adapter must forward **only Omega's own, independently priced service fee** on an ordinary
platform action, and must never forward:

- fees from trading the `$OMEGA` token itself, or any ambiguous fee on `$OMEGA` trading (not counted
  until the policy is confirmed);
- token-sale proceeds, user principal, TVL, deposits, LP principal;
- gas reimbursements, third-party/provider fees, pass-through amounts.

Third-party offchain earnings are not deposited until actually received onchain, and are labelled
offchain until reconciled. Each product registers a `metadataHash` of its public fee methodology.
Adapters aggregate user fees before forwarding; receipts never carry a user address. For privacy
products, adapters forward aggregated fees in batches with no note identifiers.

`receiptId` is the adapter's own idempotency key (e.g. `keccak256(productNamespace, internal fee id)`).
Retries with the same parameters are no-ops; refunds of a valid fee (e.g. failed downstream action) use
`refund` before settlement, full amount only.

## 2. Settlement (RevenueRouter)

- Permissionless once a receipt is at least `SETTLEMENT_DELAY` old (proposed: 1 hour = refund window).
- Keeper cadence: hourly, per asset, batches of ≤ 256 receipts (contract cap `MAX_BATCH`).
- Split: cumulative-floor 40/50/10 per asset, dust 0–2 base units carried in the router
  (vectors: `contracts/test/economics/vectors/revenue-split.json`).
- Failure modes and handling:
  - `SettlementTooEarly` / `ReceiptNotReceived` / `AssetMismatch`: the keeper's batch selection is wrong;
    rebuild the batch from indexer state; the whole batch reverts atomically, nothing partial.
  - `BackingShortfall` or `ReleaseMismatch`: the asset is not behaving as a standard token (e.g.
    rebasing). **Stop settling that asset**, delist it in the registry (no new deposits), open an
    incident. Funds stay in the collector; there is no admin path to move them, by design.
- Idempotency: settling a settled receipt reverts; the keeper can blindly retry.

## 3. Buyback keeper policy (40% bucket)

Preconditions before any live buyback: `$LOCK` token address verified, a `$LOCK` Uniswap v3
reference pool per input asset with adequate liquidity and observation cardinality for the TWAP window, at least one
market adapter reviewed and approved through the delayed path, burn method chosen (supply-reducing `burn()` preferred; the
dead-address method is recorded distinctly as "irrecoverable transfer, not supply reduction").

| Parameter | Proposed | Contract bound |
| --- | --- | --- |
| Cadence | once per day per asset, at a randomised minute | — |
| Batch size | per-asset cap ≈ 2% of the pool's 24 h volume or ≤ 0.5% price impact, whichever is smaller | `maxBatchIn[asset]`; 0 disables |
| Max slippage | 100 bps vs the keeper quote and vs the reference pool TWAP (covers pool fee + impact) | `maxSlippageBps` ≤ 1000 (hard); raising it is delayed ≥ 2 days |
| Price floor | `minOut` ≥ TWAP quote of the market's reference `$LOCK` v3 pool over 30 min × (1 − slippage) | enforced; reverts if the pool's observation history does not cover the window |
| Config changes | market approval / re-pointing, cap and slippage increases, keeper grants | schedule → execute after `CONFIG_DELAY` ≥ 2 days; guardian can cancel |
| Quote TTL | ≤ 5 minutes | `MAX_QUOTE_TTL` = 15 minutes (hard) |
| Liquidity check | adapter's live onchain quote must be ≥ `minOut` | enforced |
| Output check | measured `$LOCK` delta at the BurnVerifier ≥ `minOut` | enforced |
| Input check | adapter must consume exactly `amountIn` | enforced |

- Quotes come from the keeper's own pricing (multiple sources, e.g. pool reserves + aggregator), never
  from an admin-set price. There is no privileged pricing and no promise of price support.
- Prefer private/protected transaction submission where the chain supports it, to reduce sandwiching.
- If no market is available or every attempt fails, funds **stay reserved**. They are never moved to
  another bucket or wallet.

### Failure and retry

| Outcome | Onchain record | Keeper action |
| --- | --- | --- |
| Validation revert (expired quote, cap, slippage bound, adapter not allowed) | none (tx reverts) | fix inputs; requote |
| Market failure (adapter reverts, short output, thin liquidity, partial pull) | `BuybackAttemptFailed(attemptId, …, reason)`; funds stay reserved | back off exponentially (15 min → 6 h), halve batch size after 2 consecutive failures, alert after 3 |
| Success | `LockPurchased` + `BurnQueued` | call `BurnVerifier.burn(purchaseId)` in the next block |
| Burn failure | `BurnAttemptFailed` via `tryBurn`; `$LOCK` stays queued | retry; alert; `$LOCK` can never leave except by burn |

Purchases and burns are distinct records. Burn proof = `LockBurned` with `supplyBefore − supplyAfter
== amount` (supply-reducing) or `LockSentToIrrecoverableAddress` (dead address; supply unchanged).

## 4. Team bucket (10%)

Withdrawals only to the disclosed destination (timelock ≥ 2 days; proposed 7 days). Public ledger shows
amount, asset, transaction and destination; no payroll detail.

## 5. Reconciliation (daily, and before every root proposal)

For every asset, from chain state at a finalized block, the services check:

1. `collector.received − collector.refunded == collector.settled + collector.pending`
2. `balance(collector) ≥ pending`
3. `router.cumulativeSettled == collector.settled`, and
   `reserve.totalCredited + distributor.totalCredited + team.totalCredited + router.dust == settled`
4. each bucket's `totalCredited == floor(settled × bps / 10000)`
5. `reserve.totalCredited == reserved + totalReleased`; `executor.totalSpent == reserve.totalReleased`
6. `executor.totalLockPurchased == burnVerifier.totalQueued + totalSupplyBurned + totalIrrecoverable`
7. per epoch: `claimed + retainedOut ≤ funding`; `Σ(funding − claimed − retainedOut) + retained == distributor.accounted`
8. `team.totalCredited == team.accounted + team.totalWithdrawn`
9. the indexer's event-derived totals equal the contract views above

These mirror the Foundry invariants. Any mismatch is shown on the Transparency product as a
discrepancy (never hidden) and pauses intake (`FeeCollector.pause`) until explained.

## 6. Automated jobs

All jobs are idempotent (receipt ids, settled-status checks, per-purchase burn queue), least-privilege
(keeper holds only `KEEPER_ROLE`; root publisher only `ROOT_PUBLISHER_ROLE`), and log every attempt.
No job may run against Robinhood Chain mainnet or testnet without an approved deployment.
