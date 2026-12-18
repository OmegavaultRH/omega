# Omega bridge: Omega's own cross-chain infrastructure

Internal technical documentation. The design decisions behind it are in `docs/adr/ADR-004-cross-chain.md` (§12).
Public page: `apps/docs/content/user/bridges.md` ("Omega bridge").

State (2026-12-15, checked 2026-12-18): **built and tested, not deployed.** Registry entry `cross-chain-infra`: `local_implementation`,
Launching soon.

## 1. What it is

An intent bridge between Robinhood Chain (4663) and Ethereum (1). Payouts are verified by the canonical Arbitrum
messaging, and Omega holds no reserve.

| Piece | File |
| --- | --- |
| Shared logic: escrow, settlement, limits, governance | `contracts/src/xchain/OmegaXChainEndpoint.sol` |
| Robinhood Chain side (ArbSys out, aliased retryables in) | `contracts/src/xchain/OmegaXChainEndpointL2.sol` |
| Ethereum side (retryables out, Bridge + Outbox in) | `contracts/src/xchain/OmegaXChainEndpointL1.sol` |
| Intent and message ids (ADR-004 §6) | `contracts/src/xchain/XChain.sol` |
| Client: build, decode, ids, states | `packages/chain/src/xchain.ts` |
| Screening (extension and web review) | `packages/security/src/decode.ts` and `analyze.ts` (`xchainFindings`) |
| Web flow | `apps/web/src/flows/xchain.ts`, Bridge page route "Omega bridge" |
| Add-on deploy | `contracts/script/deploy/DeployOmegaXChain.s.sol`, `VerifyOmegaXChain.s.sol`, `OmegaXChainDeployBase.sol`, `deploy/xchain.config.json`, `deploy/xchain.ethereum.config.json`, `plan.mjs --xchain` (`plan-xchain.mjs`) |

## 2. Flow

```
SOURCE chain                                         DESTINATION chain
user ── open(p) ──▶ escrow[intentId] = Open
                    (net + Omega fee held)
                                                     relayer ── fill(intent, repayTo) ──▶ recipient gets outputAmount
                                                                 fills[intentId] = Filled  (first fill wins)
          ◀──────── FILLED(intentId, repayTo) ────── canonical messaging
receiveMessage: escrow Open → Released
  net → repayTo, fee → feesAccrued → flushFees() → fee sink → FeeCollector (40/50/10 split: Launching soon)

no fill by fillDeadline:
                                                     anyone ── cancelExpired(intent) ──▶ fills[intentId] = Cancelled
          ◀──────── CANCELLED(intentId) ──────────── canonical messaging
receiveMessage: escrow Open → Refunded (net + fee → depositor)

message never arrives:
anyone ── refund(intentId) after fillDeadline + REFUND_GRACE (10 days) → depositor, in full
```

Messaging per direction:

| Message from | Transport | Who may deliver | Typical time |
| --- | --- | --- | --- |
| Ethereum endpoint → 4663 endpoint | `Inbox.createRetryableTicket(to = peer, data = receiveMessage(...))`, paid by the caller of fill / cancel (`transport` = abi.encode(maxSubmissionCost, gasLimit, maxFeePerGas)) | 4663 endpoint accepts only `msg.sender == alias(peer)` | ~10 min; manual redeem within 7 days if auto-redeem fails |
| 4663 endpoint → Ethereum endpoint | `ArbSys.sendTxToL1(peer, receiveMessage(...))`, free; `transport` empty | Ethereum endpoint accepts only `msg.sender == Inbox.bridge()` and `Outbox.l2ToL1Sender() == peer` | challenge period (~6.4 days) + an `Outbox.executeTransaction` by anyone |

## 3. Rules enforced in code

- **Ids.** Intent and message ids include both chain ids and both endpoint addresses, so they cannot be replayed on a
  fork, between networks, or against a redeployment (`XChain.sol`; shared vectors in `test/xchain/XChainIds.t.sol`
  and `packages/chain/src/xchain.test.ts`). A destination refuses an intent that does not name it, its chain or its
  peer.
- **Exactly once.** `executed[messageId]`: a duplicate message is a no-op. Escrow state moves only from Open, to
  Released or Refunded, never back. Fill and cancel are exclusive on the destination.
- **Exact amounts.** ETH: `msg.value` must match exactly. ERC-20: what arrives must equal what was asked, both into
  the escrow and to the recipient, so fee-on-transfer tokens are refused.
- **Fee.** `OmegaFeeConfig.feeBps(BRIDGE_XCHAIN)`. It is refused above 1% and above the user-signed `maxFeeBps`,
  and fixed when the intent is opened. It is taken only on release: a refund returns the fee too.
- **Payouts never block messages.** If the recipient refuses the push (a contract that rejects ETH, a blocklisted
  token address), the amount becomes a claimable `owed` credit (`claim(asset, to)`).
- **Limits.** Per asset: a per-transfer cap and a token bucket of `perWindow` per 24 h, refilled linearly. A full
  bucket plus its refill means just under `2 × perWindow` can be opened in any 24-hour interval; size caps for that
  worst case. Assets without limits are refused. Lowering limits applies at once (owner or guardian; `0/0` disables an asset). Raising
  them is queued for `CONFIG_DELAY`.
- **Peer.** Write-once. It is either set in the constructor (when the other side already exists) or proposed by the
  owner and active after `CONFIG_DELAY`. The guardian can cancel a proposal. Intake is closed while there is no peer.
- **Pause.** Owner or guardian; stops `open` only. Fills, cancels, messages, refunds, claims and fee flushes always
  work. Only the owner unpauses.
- **No admin exit.** There is no withdraw, sweep, rescue or upgrade. Balance = open escrows + unflushed fees + credits,
  exactly (invariant test).

## 4. Tests

| Suite | What |
| --- | --- |
| `test/xchain/OmegaXChainEndpoint.t.sol` | 31 unit and fuzz tests on two simulated chains (both directions, mock ArbSys / Inbox / Bridge / Outbox queues): fill → message → release, cancel → refund, proof-free refund, duplicates, late message after refund, cross-domain replay, altered intents, message authentication on both sides, fee lock-in and caps, limits and token bucket, pause scope, peer timelock, pull-payment credits, ownership, constructor bounds, no admin exit |
| `test/xchain/OmegaXChainInvariant.t.sol` | invariant campaign: random opens / fills / cancels / out-of-order and duplicate deliveries / refunds / time jumps / fee flushes. Holds: in = released + fees + refunded + in flight; balance = obligations exactly; open escrows sum to `totalEscrowed`; no release without a destination fill; relayers paid exactly the released amounts |
| `test/xchain/XChainIds.t.sol` | id vectors shared with TypeScript; domain separation fuzz |
| `test/fork/XChainFork.t.sol` | **4663 fork** (`OMEGA_FORK=1`): real WETH, a fresh OmegaFeeSink / FeeCollector, `BRIDGE_XCHAIN` added through the fee table's normal `setFee` + `applyFee` path, aliased delivery. **Ethereum fork** (`OMEGA_L1_FORK=1`): the real Robinhood Chain Inbox / Bridge / Outbox; a fill creates a real retryable to the peer; only the Bridge with the peer as L2 sender is accepted |
| `packages/chain/src/xchain.test.ts` | ids equal Solidity, builders round-trip, ABI and events exist in the compiled contract, log parsing recomputes ids, state machine |
| `packages/security/src/xchain.test.ts` | decoding as `bridge`; recipient / amount mismatch → high risk; expired deadline; relayer fill, cancel, refund, claim, rollup-only messages explained |
| `apps/web` | flow unit tests and the E2E `exec_xchain_open` on a local 4663 fork |

Run:

```sh
cd contracts && ~/.foundry/bin/forge test --match-path 'test/xchain/*'
OMEGA_FORK=1 OMEGA_L1_FORK=1 ~/.foundry/bin/forge test --match-path test/fork/XChainFork.t.sol
```

## 5. Deployment: a separate add-on

The core contracts are deployed by the founder's core plan. The Omega bridge is an **add-on** that changes no core
contract and no core bytecode.

- **Fee.** `BRIDGE_XCHAIN` is a new product in the deployed `OmegaFeeConfig`. The `feeOwner` adds it with
  `setFee(keccak256("BRIDGE_XCHAIN"), 10)`. A new product waits the fee timelock (48 h); then anyone calls
  `applyFee`. Until then the rate is 0 and transfers carry no Omega fee. The plan lists this call as a fee-owner
  action.
- **Fee sink.** On 4663 it is the deployed, ownerless bridge `OmegaFeeSink` (FeeCollector product
  `omega.product.bridge.fast.v1`), so no `registerProduct` and no role step is needed. Bridge-fee income stays
  separate in the fee table (product `BRIDGE_XCHAIN`), in the endpoint's `IntentReleased` / `FeesFlushed` events, and
  as its own row in the API. On Ethereum the sink is `OmegaL1FeeForwarder`, one of the Ethereum-side fee contracts (Launching
  soon).
- **Roles** (`roles` in `deploy/xchain.config.json`): `xchainOwner` and `xchainGuardian` are set in the constructor
  (the founder's wallet for now), and `feeOwner` is for the fee action. The deployer must hold no role.

Order:

1. **4663:** `node script/deploy/plan.mjs --xchain --config deploy/xchain.config.json --deployer <fresh addr>
   --core-deployment deployments/4663/omega.json`. The founder signs it on `/admin/deploy`: one contract creation,
   with the peer still zero.
2. **Ethereum** (after `DeployOmegaEthereumFees`): set `endpoint.initialPeer` in `deploy/xchain.ethereum.config.json`
   to the 4663 endpoint, then run `DeployOmegaXChain` with that config. The Ethereum endpoint is live at once, while
   4663 only accepts it after its 2-day peer delay, so the guardian calls `pause()` on the Ethereum endpoint right
   after deployment (the script prints it as a guardian action) and `unpause()` once step 3 is done. Otherwise an
   intent opened on Ethereum in that window waits for the 10-day refund.
3. **4663:** the `xchainOwner` calls `proposePeer(<Ethereum endpoint>)`. After 2 days anyone calls `activatePeer()`.
   Intake then opens within the configured limits.
4. The `feeOwner` adds `BRIDGE_XCHAIN` (it can be done in parallel with step 1).
5. Save the add-on deployments file from `/admin/deploy` as `contracts/deployments/4663/xchain.json`.
   `node packages/chain/scripts/gen-deployments.mjs` merges its keys (`xchainEndpoint`, …) next to the core keys and
   refuses to overwrite a core key. Then rebuild the apps. The web app reads the peer, the pause state and the limits
   live from the endpoint, and shows the route only once a peer is active.

Launch limits (`deploy/xchain.config.json`) follow ADR-004 §3, which says caps stay low until the value at risk is
quantified:

| Asset | Per transfer | Per 24 h |
| --- | --- | --- |
| ETH | 0.5 | 5 |
| WETH | 0.5 | 5 |
| USDG | 1,000 | 10,000 |

`refundGrace` is 10 days and `configDelay` is 2 days.

Dry run (preview, synthetic deployers, core simulated on the fork): `plan.mjs --xchain --simulate-core <core config>
--core-deployer <synthetic>`. Its fingerprint and results are recorded in `HANDOFF.md`.

## 6. Runbook (permissionless, no Omega key needed)

| Situation | Action |
| --- | --- |
| Nobody filled by the deadline | anyone: `cancelExpired(intent, transport)` on the destination; the source refunds when the message arrives |
| 4663 → Ethereum message waiting | after the challenge period, anyone: `Outbox.executeTransaction(...)` (same proof tooling as canonical withdrawals) |
| Ethereum → 4663 retryable did not auto-redeem | anyone: `ArbRetryableTx.redeem(ticketId)` on 4663 within 7 days |
| A FILLED or CANCELLED message was lost (an Ethereum ticket cancelled or expired, a 4663 message never executed) | anyone: `resendMessage(intentId, transport)` on the destination; it sends the recorded result again and can never pay twice |
| Message never delivered | anyone: `refund(intentId)` on the source after `fillDeadline + REFUND_GRACE` |
| A payout was refused by its recipient | that account: `claim(asset, to)` |
| Fees are waiting in the endpoint | anyone: `flushFees(asset)` |
| Incident | guardian: `pause()` and `setLimits(asset, 0, 0)`; payouts and refunds keep working |

## 7. Known limits

- **Relayer risk.** A relayer that fills but does not deliver its FILLED message within `REFUND_GRACE` can lose the
  repayment, because the user may take the proof-free refund first. If the first message was lost, the relayer (or
  anyone) can send it again with `resendMessage` well before that. Relayers price the rest in.
- **Slow repayment from 4663.** Ethereum → 4663 transfers repay the relayer only after the challenge period (about
  6.4 days). Fills in that direction will cost more.
- **No relayer network or quote API yet.** The user sets the minimum to receive. A transfer nobody fills is refunded
  in full.
- **Trust.** The canonical messaging is only as safe as Ethereum, the rollup's fraud proofs and the chain owner's
  upgrade keys for the rollup contracts (ADR-004 §2). The second verification network for fast L2↔L2 routes
  (ADR-004 §4.2) is not built.
- **Launch gates.** An independent review by a reviewer with bridge experience (gate X-4) and founder approval of
  the caps (gates X-2 and X-7); see ADR-004.
