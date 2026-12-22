# OMEGA contracts

Foundry project. `export PATH=$HOME/.foundry/bin:$PATH`, then `forge build` / `forge test`.
solc 0.8.28, EVM `cancun`, optimizer 200 runs, no via-IR. Tested with unit, fuzz, invariant, local
integration and mainnet-fork tests. Fork tests start from the pinned block of `../tests/fork-blocks.json`
(`test/utils/ForkBlocks.sol`) so forge serves reruns from its RPC cache; see "Fork tests and RPC cost" in
`apps/docs/content/developers/test-environments.md` before pointing them at a paid RPC.

Deployed on Robinhood Chain mainnet (4663), addresses in `deployments/4663/`:

- Core, 2026-12-15 (`omega.json`): fee table (`OmegaFeeConfig`), fee collection and product fee adapters,
  `RevenueRouter`, `BuybackReserve`, `RewardDistributor`, `TeamTreasuryLedger`, the vault factory and ML-DSA-65
  verifier, the DEX pool registry and swap adapters, the Across and canonical-withdrawal fee wrappers.
- `OmegaSwapRouter`, 2026-12-16 (`swaprouter.json`).
- Privacy add-on, 2026-12-17 (`privacy.json`): privacy pools and Quantum Privacy Pools (ETH, USDG), PLONK
  verifiers, shielded swap, send and bridge-out adapters.
- `OmegaRelayFeeWrapper`, 2026-12-18 (`relayfee.json`).

Next deployments: `BuybackExecutor` and `BurnVerifier` (economics add-on), `HoodLockEligibilityAdapter` (with the
`$OMEGA` token), the Ethereum-side fee contracts (planned), and the Omega bridge
(`src/xchain`).

## Economics

Status: `FeeCollector`, `RevenueRouter`, the three buckets and `AssetRegistry` are deployed on 4663, and the
FeeCollector receives Omega's product fees now. The 40/50/10 split and the `$LOCK` buyback and burn are **Live**
since 2026-12-19 (`BuybackExecutor`, `BurnVerifier` and `OmegaV3BuybackAdapter` in `deployments/4663/economics.json`).
The weekly locker rewards are **Launching soon**: they start once the HoodLock eligibility adapter is deployed (Plan B).

### Constitution (fixed)

100% of Omega's own platform earnings are split **40% HoodLock `$LOCK` buy-and-burn / 50% eligible
`$OMEGA` lockers / 10% team and operations**, basis points 4000 / 5000 / 1000 of 10000, with no team
deduction before the split. These are `constant`s in `src/economics/lib/Economics.sol`, re-exported
by `RevenueRouter`. No contract has a setter for them and no contract is upgradeable.

Never deposited (enforced by what each registered product adapter is allowed to forward, see
`docs/settlement-policy.md`): `$OMEGA` trading fees, token-sale proceeds, user principal, TVL,
deposits, gas reimbursements, LP principal, third-party/provider fees, pass-through amounts.

### Architecture

```
 product fee adapters (one address per productId)
          │ collect(productId, receiptId, asset, amount)
          ▼
 ┌───────────────┐   checks  ┌───────────────┐
 │ FeeCollector  │──────────▶│ AssetRegistry │  per-chain asset list + policy flags
 │ Receipts      │           └───────────────┘
 └──────┬────────┘
        │ releaseForSettlement (router only)
        ▼
 ┌───────────────┐ 40% ┌────────────────┐ release ┌─────────────────┐ swap ┌──────────────────┐
 │ RevenueRouter │────▶│ BuybackReserve │────────▶│ BuybackExecutor │─────▶│ IMarketAdapter   │
 │ no admin      │     └────────────────┘         └───────┬─────────┘      │ (allowlisted)    │
 │ cumulative    │                                        │ $LOCK to       └──────────────────┘
 │ floor split   │                                        ▼
 │               │                                ┌──────────────┐ burn() / 0x…dEaD
 │               │                                │ BurnVerifier │──────────────────▶ destroyed
 │               │ 50% ┌───────────────────┐      └──────────────┘
 │               │────▶│ RewardDistributor │◀── Merkle root (RootPublisher, challenge window)
 │               │     └───────────────────┘      ▲
 │               │ 10% ┌────────────────────┐     │ offchain time-weighted snapshot
 │               │────▶│ TeamTreasuryLedger │     │ (event reconstruction)
 └───────────────┘     └────────────────────┘ ┌───┴────────────────────────┐
                                              │ HoodLockEligibilityAdapter │──▶ RobinhoodLocker (read-only)
                                              └────────────────────────────┘
```

| Contract | Path | Holds funds | Admin surface |
| --- | --- | --- | --- |
| `AssetRegistry` | `src/economics/AssetRegistry.sol` | no | `ASSET_MANAGER_ROLE`: list/flag/delist |
| `FeeCollector` | `src/economics/FeeCollector.sol` | pending receipts | `PRODUCT_MANAGER_ROLE`, `PAUSER_ROLE` (intake only), one-shot `bindRouter` |
| `RevenueRouter` | `src/economics/RevenueRouter.sol` | dust only (0–2 units/asset) | **none** |
| `BuybackReserve` | `src/economics/BuybackReserve.sol` | 40% bucket | one-shot `bindRouter`, `bindExecutor` |
| `BuybackExecutor` | `src/economics/BuybackExecutor.sol` | nothing between txs | `KEEPER_ROLE`, `MARKET_MANAGER_ROLE` (bounded, delayed), `BUYBACK_GUARDIAN_ROLE` (cancel/pause) |
| `BurnVerifier` | `src/economics/BurnVerifier.sol` | purchased `$LOCK` queued for burn | one-shot `bindExecutor`; burn is permissionless |
| `RewardDistributor` | `src/economics/RewardDistributor.sol` | 50% bucket | `ROOT_PUBLISHER_ROLE`, `ROOT_GUARDIAN_ROLE`, `POLICY_ADMIN_ROLE` |
| `TeamTreasuryLedger` | `src/economics/TeamTreasuryLedger.sol` | 10% bucket | admin proposes destination (timelocked), `TEAM_OPERATOR_ROLE` withdraws |
| `HoodLockEligibilityAdapter` | `src/economics/HoodLockEligibilityAdapter.sol` | no | none (pure view) |

Shared code: `lib/Roles.sol` (own minimal access control, no OpenZeppelin), `lib/ReentrancyGuard.sol`,
`lib/AssetTransfer.sol` (safe ERC-20/native transfers), `lib/MerkleProofLib.sol`,
`lib/AllocationSink.sol` (bucket base), `interfaces/*`.

### State machines

Receipt (FeeCollector), keyed by `keccak256(productId, receiptId)`:

```
None ──collect──▶ Received ──router.settle (after SETTLEMENT_DELAY)──▶ Settled   (terminal)
                     └──────refund (product adapter, full amount)─────▶ Refunded  (terminal)
```

- Idempotent: retrying `collect` with identical `(productId, receiptId, asset, amount)` and no native
  value is a no-op returning `created = false` and pulls nothing. Any other retry reverts
  (`ReceiptConflict`), which also returns attached ETH.
- Refunds are full-amount only and only while `Received`. Settled receipts cannot be refunded.

Epoch root (RewardDistributor):

```
None ──proposeRoot (epoch closed)──▶ Proposed ──CHALLENGE_WINDOW elapses──▶ Active (immutable)
                                        └──vetoRoot (guardian, inside window)──▶ None
```

Buyback attempt (BuybackExecutor): validation failure → revert (nothing recorded);
market failure → `BuybackAttemptFailed`, funds stay in the reserve; success → `LockPurchased`
(Purchase record) and `BurnQueued`. Burn (BurnVerifier) is a separate step: `LockBurned` or
`LockSentToIrrecoverableAddress`; failure keeps the `$LOCK` queued (`BurnAttemptFailed` via `tryBurn`).

### Dust policy (cumulative floor)

Per asset, let `C` be the lifetime settled amount. Bucket targets are `floor(C·4000/10000)`,
`floor(C·5000/10000)`, `floor(C·1000/10000)`; each settlement transfers only the increase since the
last settlement. `dust = C − Σ targets ∈ [0, 2]` stays in the router, is attributed to no bucket, and
is automatically carried into the next settlement of the same asset. Consequences, all tested:
never lost, never double-allocated, never converted across assets, each bucket's lifetime total is
exactly its floor share (so team ≤ 10% always). Shared vectors for the TS mirror:
`test/economics/vectors/revenue-split.json` (checked by `RevenueSplitVectors.t.sol`).

### Token policy

| Class | Policy | Enforcement |
| --- | --- | --- |
| Native ETH | supported | sentinel `0xEeee…EEeE`, `msg.value == amount` |
| Standard ERC-20 | supported | listing probe (code, `totalSupply`, `balanceOf`, `decimals`) |
| Fee-on-transfer | rejected | listing refuses the class; `collect` measures balance delta and reverts `TransferAmountMismatch` on any difference |
| Rebasing / elastic | rejected | listing refuses the class; settlement requires `balance ≥ pending` (`BackingShortfall`) and the router requires received == released (`ReleaseMismatch`), so a mis-listed rebasing token freezes instead of mis-allocating |
| False-returning / no-code | rejected | `AssetTransfer` treats `false`, malformed return data, or no code as failure |
| Reentrant callbacks | contained | every state-changing entry point is `nonReentrant`; tested with a callback token |
| Unlisted / wrong chain | rejected | registry pins `CHAIN_ID` at deploy; every asset reads as unsupported on another chain id |

### Roles, upgradeability and pause scope

- **Upgradeability: none.** No proxies, no `delegatecall`, no `selfdestruct`. Wiring between contracts
  is done once (`bindRouter`, `bindExecutor`) and cannot be changed.
- **No sweep.** No function in any economics contract can move an arbitrary asset to an arbitrary
  address. Assets sent outside the router are not accounted and stay where they are.
- **Pause** (`FeeCollector.PAUSER_ROLE`) blocks only `collect`. Refunds, settlement, buybacks, burns,
  root publication, claims and team withdrawals all continue (tested in `test_pauseOnlyBlocksIntake`).
- `MARKET_MANAGER_ROLE` can schedule markets (adapter + input asset + reference Uniswap v3 pool), batch-cap
  increases and `maxSlippageBps` increases (hard ceiling 1000 = 10%); each executes only after `CONFIG_DELAY`
  (≥ 2 days) and a `BUYBACK_GUARDIAN_ROLE` holder can cancel. `KEEPER_ROLE` grants are delayed the same way.
  Revoking markets, lowering caps (0 disables buybacks) or slippage, and pausing buybacks are instant. Every
  buyback is floored at the reference pool's TWAP quote × (1 − `maxSlippageBps`) (red-team RT-06/RT-07).
- `ROOT_PUBLISHER_ROLE` can only propose a root for a closed epoch, once; `ROOT_GUARDIAN_ROLE` can only
  veto during the challenge window; claims are capped per epoch and asset by actual funding.
- `POLICY_ADMIN_ROLE` can set a prospective unclaimed expiry (0 or ≥ 90 days) and re-allocate the
  `retained` ledger only into a current or future epoch of the same distributor.
- Team destination changes are two-step with a timelock ≥ 2 days, public via events; withdrawals go
  only to the active destination.

### Events schema (indexer contract)

| Contract | Event |
| --- | --- |
| AssetRegistry | `AssetListed(asset, tokenClass, decimals, flags)`, `AssetFlagsUpdated(asset, old, new)`, `AssetDelisted(asset)` |
| FeeCollector | `FeeReceived(key, productId, receiptId, asset, amount, blockNumber, timestamp)`, `DuplicateReceiptIgnored(key, productId, receiptId)`, `ReceiptRefunded(key, productId, asset, amount, to)`, `ReceiptSettled(key, settlementId, asset, amount)`, `ProductRegistered`, `ProductStatusChanged`, `RouterBound`, `IntakePaused`, `IntakeUnpaused` |
| RevenueRouter | `SettlementExecuted(settlementId, asset, receiptCount, amount, toBuyback, toRewards, toTeam, dustCarried)` |
| Buckets (all) | `AllocationReceived(asset, amount, totalCredited)`, `RouterBound` |
| BuybackReserve | `ReserveReleased(asset, amount, executor)`, `ExecutorBound` |
| BuybackExecutor | `BuybackAttempted(attemptId, assetIn, adapter, amountIn, minOut)`, `BuybackAttemptFailed(attemptId, assetIn, amountIn, reason)`, `LockPurchased(purchaseId, attemptId, assetIn, adapter, amountIn, lockOut, quotedOut)`, `TwapReference(attemptId, pool, meanTick, twapOut, twapFloor)`, `MarketSet`, `MarketRevoked`, `OperationScheduled`, `OperationCancelled`, `OperationExecuted`, `Paused`, `Unpaused`, `MaxSlippageUpdated`, `BatchCapUpdated` |
| BurnVerifier | `BurnQueued(purchaseId, amount)`, `LockBurned(burnId, purchaseId, amount, supplyBefore, supplyAfter)`, `LockSentToIrrecoverableAddress(burnId, purchaseId, amount, irrecoverableAddress)`, `BurnAttemptFailed(purchaseId, reason)` |
| RewardDistributor | `EpochFunded(epoch, asset, amount, epochTotal)`, `RootProposed(epoch, root, totalEligibleWeight, snapshotHash, activatesAt)`, `RootVetoed(epoch, root, reasonHash)`, `Claimed(epoch, account, asset, amount)`, `RetainedZeroEligible`, `UnclaimedExpired`, `RetainedReallocated`, `UnclaimedExpiryUpdated` |
| TeamTreasuryLedger | `DestinationProposed(dest, disclosure, eta)`, `DestinationProposalCancelled`, `DestinationActivated(dest, disclosure)`, `TeamWithdrawal(asset, destination, amount, operator)` |
| Roles (all) | `RoleGranted(role, account, sender)`, `RoleRevoked(role, account, sender)` |

Transaction hashes are not readable onchain; indexers take them from the log. Receipts store no
payer or user address.

### Reward epochs

Epoch origin and length are **immutable constructor parameters** of `RewardDistributor` (length
≥ 1 day and a whole number of hours, origin aligned to a UTC hour), as is the initial unclaimed
expiry. The proposed defaults — UTC weekly epochs from Monday 00:00 UTC (`origin = 345600`,
`length = 7 days`) and "retained, no expiry" — appear only in `script/DeployEconomicsLocal.s.sol`,
the test fixture and `docs/reward-policy.md`, where they are proposed for approval.
Leaves bind `(chainid, distributor, epoch, account, asset, amount)` and are double-hashed.

### Tests

```
forge test --match-path 'test/economics/**'
```

Result on 2026-12-14: **150 passed, 0 failed, 0 skipped** across 12 suites (full repo `forge test`:
196 passed, 0 failed). Fuzz runs 512; invariant 128 runs × depth 64 (8,192 handler calls), and the
invariant campaign also passes with `FOUNDRY_INVARIANT_FAIL_ON_REVERT=true` (0 reverts).

| Suite | Tests | Covers |
| --- | ---: | --- |
| `AssetRegistry.t.sol` | 19 | listing, classes, flags, delist/relist, wrong chain |
| `FeeCollector.t.sol` | 26 | receipts, idempotency, conflicts, native, FoT/false-return rejection, refunds, pause |
| `RevenueRouter.t.sol` | 21 | 40/50/10, dust carry, batches, delays, sinks, 3 fuzz tests |
| `RevenueSplitVectors.t.sol` | 2 | shared JSON vectors through the real pipeline |
| `Buyback.t.sol` | 25 | purchase vs burn records, every validation revert, malicious markets, retries, irrecoverable mode |
| `RewardDistributor.t.sol` | 16 | default and non-default epoch configs, roots, veto, claims, zero supply, retained, expiry |
| `TeamTreasuryLedger.t.sol` | 7 | timelocked destination, withdrawals, isolation |
| `Adversarial.t.sol` | 18 | reentrancy (collect/settle/refund/claim), FoT, rebasing, lying adapter, expired quote, proof replay, wrong chain id, zero supply, late fees, delayed settlement, pause scope |
| `HoodLockIntegration.t.sol` | 6 | local `RobinhoodLocker` copy: create, transfer, extend, expire, withdraw, index quirk |
| `Roles.t.sol` | 7 | access control, guard, constants, Merkle fuzz |
| `DeployScript.t.sol` | 2 | script refuses 4663, 46630 and non-anvil chains |
| `invariant/EconomicsInvariant.t.sol` | 1 (5 invariants) | conservation, exact split, buckets backed, claims ≤ allocation, no double claims |

Invariants checked after every random sequence of collect / retry / refund / settle / warp /
buyback(+burn) / publishRoot / claim / teamWithdraw over 3 assets and 3 users:
`received − refunded == settled + pending`; `buyback + rewards + team + dust == settled` with each
bucket exactly its floor share; every bucket's balance ≥ its liability; executor never holds funds;
purchased `$LOCK` == queued + burned; per epoch `claimed + retainedOut ≤ funding`; distributor
sub-ledgers reconcile to `accounted`; zero successful double claims.

### Gas report

From `forge test --match-path 'test/economics/**' --gas-report` (2026-12-14, local EVM; Robinhood
Chain is an Arbitrum Orbit chain, so L1 data costs are additional and not measured here).

| Contract | Deployment gas | Size (bytes) |
| --- | ---: | ---: |
| AssetRegistry | 1,086,876 | 5,008 |
| FeeCollector | 1,774,189 | 8,174 |
| RevenueRouter | 835,904 | 4,171 |
| BuybackReserve | 881,273 | 3,917 |
| BuybackExecutor | 4,578,586 (was 2,263,482 before the RT-06/RT-07 TWAP floor + delay) | 21,947 |
| BurnVerifier | 1,210,672 | 5,785 |
| RewardDistributor | 2,122,073 | 10,240 |
| TeamTreasuryLedger | 1,087,209 | 4,972 |
| HoodLockEligibilityAdapter | 645,067 | 3,046 |

| Function | Median gas | Max gas |
| --- | ---: | ---: |
| `FeeCollector.collect` | 226,025 | 326,581 |
| `FeeCollector.refund` | 71,030 | 167,151 |
| `RevenueRouter.settle` (1–12 receipts) | 224,939 | 637,763 |
| `BuybackExecutor.executeBuyback` | 412,500 (was 382,884) | 576,424 for a successful ERC-20 buyback with a mock reference pool (was 545,711); the report's raw max (7.8M) is the RT-30 returndata-bomb test |
| `BurnVerifier.burn` | 162,442 | 235,941 |
| `RewardDistributor.proposeRoot` | 118,967 | 118,967 |
| `RewardDistributor.claim` | 128,505 | 200,707 |
| `TeamTreasuryLedger.withdraw` | 60,635 | 95,978 |
| `HoodLockEligibilityAdapter.eligibleByOwner` (3 ids) | 42,054 | 42,514 |

Medians include cold-storage first writes made by tests; treat them as upper-bound budgets.

### Local deployment

`script/DeployEconomicsLocal.s.sol` deploys the stack against TEST-ONLY mocks and refuses any chain
id other than 31337 (explicitly 4663 and 46630). `forge script script/DeployEconomicsLocal.s.sol`
(no RPC, no broadcast) simulates it in memory. Mainnet deployments use `script/deploy/` (see `docs/deployment/mainnet-runbook.md`).

### Test-only mocks (`src/mocks`)

`MockERC20`, `FeeOnTransferERC20`, `RebasingERC20`, `ReentrantERC20`, `FalseReturnERC20`, `MockLOCK`
(burnable; plus `FakeBurnLOCK` whose burn does not reduce supply), `TestOMEGA` (test token, not the
`$OMEGA` token), `MockMarketAdapter` (honest / short-change / revert / partial-pull / lying-quote
modes). `RobinhoodLocker.sol` is an unmodified copy of HoodLock's locker for local tests only.

### Related documents

`docs/reward-policy.md`, `docs/settlement-policy.md`.

## Cross-chain (`src/xchain`): the Omega bridge

The Omega bridge is an intent bridge between Robinhood Chain and Ethereum. Payouts are verified by canonical
Arbitrum messaging, and Omega holds no reserve. `OmegaXChainEndpoint` contains the escrow, settlement, limits and
governance. `OmegaXChainEndpointL2` (4663: `ArbSys.sendTxToL1` out, aliased retryables in) and
`OmegaXChainEndpointL1` (Ethereum: `Inbox.createRetryableTicket` out, Bridge + Outbox sender check in) add the
transport for each side. `XChain` holds the intent and message ids.

The design is in `docs/adr/ADR-004-cross-chain.md` §12; how it works and how to run it is in `docs/xchain.md`.

| Topic | Details |
| --- | --- |
| Tests | `test/xchain/*`: unit, fuzz and invariant tests on two simulated chains. Fork tests: `OMEGA_FORK=1 OMEGA_L1_FORK=1 forge test --match-path test/fork/XChainFork.t.sol` |
| Deployment | A separate add-on next to the deployed core: `script/deploy/DeployOmegaXChain.s.sol`, `deploy/xchain.config.json`, `node script/deploy/plan.mjs --xchain …` |
| Fee | Product `BRIDGE_XCHAIN`, added to the deployed `OmegaFeeConfig` by the fee owner |
