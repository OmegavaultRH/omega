# Shielded actions — spend a note straight into a swap, a send or a bridge-out

**Status: deployed on Robinhood Chain 4663 on 2026-12-17** (plan `0x2959e5ec…ddf077`, `contracts/deployments/4663/privacy.json`).
Private sends (`ShieldedSendAdapter` `0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75`) and private bridge-out
(`ShieldedBridgeAdapter` `0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC`) are Live. Shielded swaps (`ShieldedSwapAdapter`
`0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92`) are live since 2026-12-18: `enableRouter(SwapRouter02)` was sent on the
legacy `OmegaSwapFeeAdapter` `0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076` (`routerEnabled` true, checked on chain). Batch swaps (`ShieldedBatchSwap`
`0xD9bDB45386E246532631F7ABA5fDf36837e029B9`) are deployed but not offered on Robinhood Chain (only one token pool).
Amounts, tokens and timing are public in every action. Proofs are PLONK (snarkjs 0.7.6, BN254, `uint256[24]`) over the public Hermez Powers
of Tau `powersOfTau28_hez_final_15.ptau`: there is no circuit-specific setup, no ceremony and no Omega setup secret
(`contracts/circuits/README.md`, `docs/privacy/deploy-addon.md`).

## 1. What it does

Without shielded actions, using funds from a privacy pool takes two public steps: withdraw to an address, then
swap, send or bridge from that address. The second step is signed by that address, so it ties the action to the
withdrawal and often to the rest of that address's history.

A **shielded action** spends the note directly into the action, in one transaction:

```
relayer ──withdraw(w, proof, pub)──▶ privacy pool A
                                       │ 1. checks proof, root, ASP root, nullifier, context(w) == pub[5]
                                       │ 2. marks nullifier spent, inserts change note, pays relay fee
                                       │ 3. pays the adapter, then calls adapter.onShieldedWithdraw(asset, amount, w.data)
                                       ▼
                               action adapter ──▶ Uniswap v3 swap → deposit into pool B   (ShieldedSwapAdapter)
                                              ──▶ deposit into pool B for the recipient    (ShieldedSendAdapter, note mode)
                                              ──▶ pay an ERC-5564 stealth address          (ShieldedSendAdapter, stealth mode)
                                              ──▶ ArbSys.withdrawEth / L2GatewayRouter      (ShieldedBridgeAdapter)
```

If the action fails for any reason (slippage, deadline, wrong pool, reused precommitment, a reverting token), the
whole transaction reverts and **the note is not spent**.

No circuit changed. The circuit already has a public `context` signal that the pool computes in Solidity. It now
also covers the action data:

```
context = keccak256(abi.encode(CONTEXT_DOMAIN, chainid, pool, SCOPE,
                               processor, recipient, feeRecipient, relayFee, keccak256(data))) mod r
CONTEXT_DOMAIN = keccak256("OMEGA_PRIVACY_POOL_WITHDRAW_V1")      // was ..._V0
```

Every field of the action (router, fee tier, minimum output, deadline, output pool, output precommitment, stealth
address, L1 recipient, …) is therefore fixed by the proof. A relayer or a front-runner who changes one byte gets
`ContextMismatch`; recomputing the context for the edited data gets `InvalidProof`.

Plain withdrawals are the same call with `data = 0x`. **V0 proofs no longer verify**: any proof generated before
this change must be regenerated (local fixtures were).

## 2. Contracts

| File | Role |
| --- | --- |
| `contracts/src/privacy/PrivacyPoolBase.sol` | `Withdrawal.data`, V1 context, `MAX_ACTION_DATA = 1024`, action callback after all state writes and transfers, `ShieldedActionExecuted` event. A non-empty `data` requires `recipient` to have code. |
| `contracts/src/privacy/interfaces/IShieldedAction.sol` | `onShieldedWithdraw(asset, amount, data) returns (bytes4)`; the adapter must return the selector. |
| `contracts/src/privacy/actions/ShieldedActionBase.sol` | Shared checks: caller must be a pool registered in `PrivacyPoolRegistry` and `asset` its asset; the adapter must hold `amount`; the action must spend **exactly** `amount` (balance after = balance before − amount); own reentrancy lock; no owner, no admin, no sweep. |
| `contracts/src/privacy/actions/ShieldedSwapAdapter.sol` | Swap through the existing `OmegaSwapFeeAdapter` (this adapter is the quote's `user` and `recipient`), then deposit the whole output into `outputPool` with the user's precommitment. Native ETH pools wrap/unwrap WETH. |
| `contracts/src/privacy/actions/ShieldedSendAdapter.sol` | Note mode: deposit into a registered pool of the same asset with the recipient's precommitment. Stealth mode: pay an ERC-5564 stealth address and announce through the ERC-5564 announcer (or emit the same event if none is configured). |
| `contracts/src/privacy/actions/ShieldedBatchSwap.sol` | Stretch: epoch-batched shielded swaps (§2.4). Holds escrowed intents between epochs. |
| `contracts/src/privacy/actions/ShieldedExit.sol` | Exit path for notes an action creates (§2.5), inherited by the swap and send adapters and the batch contract: `exitRagequit` / `exitRagequitPQ`. |
| `contracts/src/privacy/actions/ShieldedBridgeAdapter.sol` | ETH: `ArbSys(0x64).withdrawEth(l1Recipient)`. ERC-20: `L2GatewayRouter.outboundTransfer(l1Token, l1Recipient, amount, "")`, only if `calculateL2TokenAddress(l1Token)` equals the pool's asset. |

### 2.1 Reentrancy and CEI

The pool's lock has a third state, `ACTION_CALLBACK`, used only while the adapter runs. In that state `deposit` may
enter (so an adapter can re-deposit into the same pool, e.g. a private send inside one pool), while `withdraw`,
`ragequit` and `flushFees` revert with `Reentrancy`. By the time the callback runs, the nullifier is spent, the
change note is inserted, `totalNoteValue` is reduced and the relay fee and the adapter payment are transferred, so
the pool's state is final. Tested with a real proof in `test_realProof_callbackCanOnlyDeposit`.

### 2.2 Data formats

All are `abi.encode` of a struct; the SDK builds them (`packages/sdk/src/shielded.ts`).

| Adapter | Struct |
| --- | --- |
| Swap | `(address router, uint24 poolFee, uint256 minAmountOut, uint64 deadline, address outputPool, uint256 outputPrecommitment, bytes32 exitCommitment, uint16 maxFeeBps)` |
| Send | `(uint8 mode, address pool, uint256 precommitment, address stealthAddress, bytes ephemeralPubKey, uint8 viewTag, bytes32 exitCommitment, uint16 maxFeeBps)`; mode 1 = note, 2 = stealth; the fields of the other mode must be zero/empty (stealth mode creates no note, so its `exitCommitment` must be 0) |
| Batch intent | `(uint64 epoch, address router, uint24 poolFee, address outputPool, uint256 minAmountOut, uint256 outputPrecommitment, uint256 refundPrecommitment, bytes32 exitCommitment)` |
| Bridge | `(address l1Recipient, address l1Token, uint16 maxFeeBps)`; `l1Token = 0` for ETH |

`maxFeeBps` (swap, send, bridge; added 2026-12-14) is the highest Omega fee the user accepts for the action. It is
part of `data`, so the proof binds it. The adapter charges the current governed rate from `OmegaFeeConfig`
(`SWAP_SHIELDED` for swaps, `RELAY_MARGIN` for sends and bridge-outs) and reverts `FeeAboveSigned` if the rate is
higher, leaving the note unspent (`docs/economics/fees.md` §3.2). Same layout in `packages/chain/src/privacyPool.ts`,
the SDK encoders, the transaction analyzer and the prover fixtures. The batch intent has no `maxFeeBps`.

`exitCommitment = keccak256(abi.encode(exitOwner, salt))` is required (non-zero) wherever a note is created (§2.5).

A **receive code** (`omega-rc2:<chainId>:<pool>:<precommitment>:<exitCommitment>`) is what a recipient shares to get
a note. The recipient's wallet generates the nullifier, the secret, a fresh exit owner and a salt and keeps them;
the sender only sees the precommitment and the exit commitment. Use one code per payment: a precommitment can be
used only once per pool. `omega-rc1` codes (no exit commitment) are refused by the SDK.

### 2.3 Swap economics and checks (reuse of the DEX fee path)

The shielded swap calls `OmegaSwapFeeAdapter.swap` directly, so it gets the same rules as every Omega swap
(ADR-003 §5): router from the timelocked allowlist (SwapRouter02 on 4663), Omega fee
`floor(amount × FEE_BPS / 10000)` in the input token to the `FeeCollector` as one receipt under the DEX product (then
the usual 40/50/10 split downstream), AssetRegistry token policy, `minAmountOut > 0`, deadline at most 1 hour ahead
at execution, output measured on actual delivery, exact approvals reset to 0. The output pool's own deposit fee and
`MIN_DEPOSIT` apply to the new note.

Governed fee (2026-12-14): when deployed with `OmegaFeeConfig`, the adapter first takes a surcharge
`SWAP_SHIELDED − OmegaSwapFeeAdapter.FEE_BPS` (0.50 % − 0.30 % = 0.20 % at launch) in the input asset and sends it to
the privacy `OmegaFeeSink` (→ FeeCollector). The total Omega fee of a shielded swap is therefore `SWAP_SHIELDED`,
capped by the proved `maxFeeBps`. Without a fee config (constructor zero) there is no surcharge.

### 2.4 Batch mode (stretch goal): `ShieldedBatchSwap`

`contracts/src/privacy/actions/ShieldedBatchSwap.sol`. A spent note becomes an **intent** for the current epoch
(default in tests: 10 minutes). Intents with the same input asset, router, fee tier and output pool form one batch.
After the epoch ends anyone calls `execute(batchId, include[])`: **one** swap through `OmegaSwapFeeAdapter` (one Omega
fee on the total), minimum output = the tightest included intent's minimum scaled to the total, then one new note
per intent with its pro-rata share (`floor(out × aᵢ / A)`, remainder to the last). Effects: one DEX swap and one
execution time for many users, so the DEX trade and its timing no longer map to one spend.

Intent data: `(uint64 epoch, address router, uint24 poolFee, address outputPool, uint256 minAmountOut,
uint256 outputPrecommitment, uint256 refundPrecommitment)`. The spend reverts if it lands in another epoch.

Liveness and failure handling:
- the executor may exclude intents whose minimum cannot be met (a single greedy intent cannot block a batch);
  excluded intents are refunded at once as a new note in their source pool (`refundPrecommitment`);
- a batch not executed within `REFUND_DELAY` after its epoch is refunded by anyone (`refundExpired`);
- every delivery uses `try`: a failed output deposit (e.g. a front-run precommitment) falls back to the refund
  precommitment in the output pool; if that also fails the amount stays owed and anyone can `retry`. Other intents
  are unaffected. Red team 2 (RT2-P-01): when both precommitments are taken (a griefer deposits with them first;
  they are public in the spend calldata) or the pool closed deposits, `retry` can never succeed, so the intent's
  exit owner can take the owed amount directly with `claimOwed(id, i, salt)` (public, like `exitRagequit`). The
  exit owner can also take a still-pending intent's input back once the execution window has closed, so a batch
  too large to settle in one transaction cannot freeze it;
- intake refuses an intent whose amount is below the source pool's `MIN_DEPOSIT` or whose `minAmountOut` is below
  the output pool's `MIN_DEPOSIT` (RT2-P-02: such a refund or share could never be deposited as a note);
- `escrowed[token]` tracks exactly what is owed; balance ≥ escrowed is an invariant (`invariant_batchEscrowCovered`).

Unlike the other adapters, **this contract holds funds between calls** (by design). ERC-20 pools only. Notes it
creates (outputs, refunds and fallbacks) have the batch contract as depositor and record the intent's exit
commitment, so each keeps a ragequit path (§2.5). An executor can delay (exclude intents,
which refunds them) but cannot redirect funds. Tests: `contracts/test/privacy/actions/ShieldedBatchSwap.t.sol`.

### 2.5 Exit path for notes created by an action (`ShieldedExit`)

A note that an adapter deposits has the **adapter** as on-chain depositor, and the pool's `ragequit` requires
`msg.sender == depositor`. Without more, such a note could leave only through an ASP-approved withdrawal. To keep
an exit that needs no ASP:

1. The action data carries `exitCommitment = keccak256(abi.encode(exitOwner, salt))`. `exitOwner` is a fresh
   address chosen by the note's owner (for a send: by the **recipient**, inside the receive code). The data is
   hashed into the proof's context, so a relayer cannot swap in its own exit (tested with a real proof).
2. Right after its `pool.deposit` succeeds, the contract records `exitCommitmentOf[pool][label]`, with
   `label = keccak256(SCOPE, depositNonce) mod r`, exactly as the pool computed it.
3. `exitRagequit(pool, proof, pub, salt)` (or `exitRagequitPQ(pool, value, label, nullifier, secret, pqPublicKey,
   pqSignature, salt)` for a QuantumAuth pool, where the ML-DSA authorization must name the adapter as ragequitter) checks
   `keccak256(abi.encode(msg.sender, salt)) == exitCommitmentOf[pool][label]`, deletes the entry, calls the pool's
   `ragequit` as depositor and sends the **full** amount it received to `msg.sender` in the same transaction. A
   balance-delta check makes it revert if anything stays behind; the call has its own reentrancy lock.

Why a commitment and not a plain `exitOwner` address: the data is in calldata, so a plain address would be public
when the action runs. With the commitment, `exitOwner` stays off-chain until it is used, and the pool and the
adapters stay registry-agnostic and fund-free. Using the exit is a public ragequit: it links `exitOwner` to that
note, as any ragequit does. For a classical pool, `proof` is the pool's ragequit proof (circuit revision 2, red team
RT2-P-07): it proves knowledge of the note's nullifier and secret for `pub = [commitment, nullifierHash, value, label,
context]` with `context = pool.ragequitContext(adapter)`. The nullifier and secret never appear in calldata, so a
copied or reverted exit transaction cannot be turned into a withdrawal, and the exit owner still needs the note's
secrets to make the proof. Anyone else, or the exit owner with a wrong salt, gets `NotExitOwner`.

Tests: `test_realProof_aspNeverApproves_exitOwnerRagequitsFullValue` (real proof; the target pool's ASP root is
never set; the pool's own ragequit is refused to the exit owner, a third party and a wrong salt are refused, and the
exit owner receives the full value), `test_realProof_tamperingAnyDataFieldBreaksContext` (changed `exitCommitment` →
`ContextMismatch`), `test_exit_swapOutputNote_aspNeverApproves`, `test_exit_quantumAuthPool`,
`test_exit_onlyRecordedLabel`, `test_exit_zeroCommitmentRefused`, `test_batch_outputAndRefundNotes_exitRagequit`,
`test_batch_zeroExitCommitmentRefused`, the invariant handler's `exitRagequit` action (`invariant_adaptersRetainNothing`
holds after every exit), and the fork test (the USDG output note is ragequit by its exit owner).

### 2.6 Inbound: Ethereum → pool

No adapter is needed. A retryable ticket created on Ethereum (`Inbox.createRetryableTicket`) with
`to = pool`, `l2CallValue = amount` and `data = deposit(address(0), amount, precommitment)` executes on Robinhood Chain
as a normal deposit. The recorded depositor is the L2 `msg.sender`: the L1 EOA itself, or for an L1 contract its
alias (`L1 address + 0x1111000000000000000000000000000000001111`). That address is the only one that can ragequit,
so an L1 contract must be able to send a second retryable to ragequit. If the deposit reverts (reused precommitment,
below the minimum, deposits closed), the ticket stays redeemable for 7 days on 4663 and the value then goes to the
`callValueRefundAddress`. ERC-20 deposits arrive through the token gateway, which does not call arbitrary contracts,
so they take two steps (bridge, then deposit). Tested with a simulated aliased sender in
`test_inbound_retryableDepositFromAliasedL1Sender_thenRagequit`; no real retryable was sent.

## 3. What is hidden and what is not

| Hidden (when used well) | **Not** hidden |
| --- | --- |
| **The on-chain link between the original depositor and the action.** The swap, send or bridge message is executed by the adapter inside a pool withdrawal; no account of the user appears, and the proof does not reveal which deposit is spent. | **Amounts.** `withdrawnValue` is a public signal; the swap input and output, the send amount and the bridge amount are all visible. |
| Which note in the pool was spent (zero-knowledge), within the pool's anonymity set. | **Timing.** Deposit and action times are public. A deposit followed shortly by an action of a matching amount is easy to link. |
| For a note-mode send, who the recipient is (only their precommitment is public). | **Anonymity-set size.** With few deposits, or few deposits of a similar amount, the set is small. Local tests use 3–4 deposits: that is a mechanics test, not privacy. |
| | **The action itself**: tokens, pools, the output pool, the stealth address, the L1 recipient. A new note's deposit (amount, pool, precommitment) is public and in the same transaction as the spend. |
| | **Network metadata.** The sequencer, your RPC provider and the relayer see your IP address and request timing unless you use Tor or a trusted VPN. Omega does not provide network-level privacy. |
| | **ASP association sets still apply.** A spend needs the note's label in the pool's current ASP root. Notes created by an action have the **adapter** as on-chain depositor; whether an ASP approves such labels is the ASP's policy. If it does not, the note's exit owner can still ragequit it through the adapter (§2.5), which is public. |

## 4. Recommended practices

- **Use round amounts** and withdraw amounts that many others also use. Avoid amounts that match one deposit.
- **Wait** between deposit and action, and avoid acting right after your own deposit.
- **Use a relayer** (`services/relayer`): self-submitting from your own account links the gas payer to the action.
  The relayer is paid out of the note and cannot change the action.
- **Use a fresh receive code** for each private send; never reuse one.
- Set a realistic `minAmountOut` (the SDK refuses 0) and a short deadline (≤ 1 h; the SDK refuses more).
- Use Tor or a trusted VPN if your IP address matters.

## 5. Threat model

| Actor | Can | Cannot |
| --- | --- | --- |
| Relayer / processor | refuse, delay or drop the job; see metadata (§3); pay gas for a failed tx (it simulates first) | change any action field, strip the action, redirect funds, change the fee (context binding); spend twice (nullifier) |
| Front-runner / mempool observer | copy the transaction (fails `NotProcessor`); grief by depositing first with your output precommitment (your action reverts, note stays unspent; re-prove with a new precommitment) | redirect funds or take the output |
| MEV / sandwich | move the price up to your `minAmountOut` within the deadline (same as any swap; Robinhood Chain has a first-come-first-served sequencer and no public mempool, but the sequencer sees transactions) | go below `minAmountOut` |
| Malicious token (FoT, rebasing, hooks) | make the action revert | make the pool or adapter lose value: balance-delta checks fail closed; hooks cannot re-enter withdraw/ragequit/flush |
| Malicious or buggy adapter | an adapter the **user** names in the proof can misuse the funds it is paid | be used without the user naming it: the recipient is in the context; the relayer only relays to allowlisted adapters |
| Unregistered "pool" calling an adapter | nothing: adapters refuse callers not registered in `PrivacyPoolRegistry` | |
| ASP postman | withhold approval of action-created labels | move funds |
| Anyone sending stray tokens/ETH to an adapter | lose them (no sweep function; they are not counted as anyone's note value) | change any action outcome (exact-amount accounting ignores pre-existing balances) |

## 6. Red-team results (internal testing)

Hypotheses tested against the local code. "Refuted" means the attack did not work in the tests listed; it does not
mean "safe".

| ID | Hypothesis | Result | Evidence |
| --- | --- | --- | --- |
| SA-01 | Relayer edits any action field (router, minOut, deadline, output pool, precommitment, stealth key, view tag, trailing byte) | Refuted: `ContextMismatch`; recomputed context → `InvalidProof` (real proofs) | `test_realProof_tamperingAnyDataFieldBreaksContext`, `testFuzz_anyDataByteFlipBreaksContext`, fork test |
| SA-02 | Relayer strips the data so the adapter receives a plain payment | Refuted (same) | same |
| SA-03 | Relayer swaps the adapter for another one | Refuted | `test_realProof_recipientSwapToAnotherAdapterFails` |
| SA-04 | Replay of a spent action, cross-pool replay, front-run copy | Refuted: `NullifierSpent`, `ContextMismatch`, `NotProcessor` | `test_realProof_replayAndFrontRunImpossible`, fork test |
| SA-05 | A failing action still spends the note | Refuted: atomic revert, nullifier/liability/leaves unchanged, ragequit still works | `test_realProof_revertingAdapterLeavesNoteUnspent_thenRagequitWorks`, `_spendExpect` in every failure test, invariant handler |
| SA-06 | Re-entering the pool from the callback (withdraw, ragequit, flushFees) | Refuted: `Reentrancy`; deposit allowed by design | `test_realProof_callbackCanOnlyDeposit` |
| SA-07 | Adapter keeps funds, or stray balances are used | Refuted: exact-amount checks; invariant with random donations | `ShieldedActions.invariant.t.sol` (`invariant_adaptersRetainNothing`, `invariant_noLingeringAllowances`, `invariant_poolsSolvent`) |
| SA-08 | Swap without slippage protection or with a far deadline | Refuted: `NoSlippageProtection`, `Expired`, `DeadlineTooFar` | `test_swap_zeroMinOutRefused`, `test_swap_deadlinePassedOrTooFar` |
| SA-09 | Unregistered output pool, wrong-asset pool, unregistered caller | Refuted: `UnknownPool` / `WrongAsset` | `test_swap_unregisteredOutputPoolRefused`, `test_send_wrongAssetPoolRefused`, `test_adapterRejectsUnregisteredCaller` |
| SA-10 | Fee-on-transfer output token | Refuted: reverts, note unspent | `test_swap_feeOnTransferOutputRejected` |
| SA-11 | Fee bypass or fee to the wrong place | Refuted: fee goes through `OmegaSwapFeeAdapter` → `FeeCollector`; a paused collector stops shielded swaps | `test_swap_wethPoolToUsdcPool_feeToCollector_outputNote`, `test_swap_feeCollectorPausedStopsShieldedSwaps`, fork test |
| SA-12 | Bridge burns a different token than the note's asset, or the gateway under-pulls | Refuted: `TokenRouteMismatch`, `RetainedFunds` | `test_bridge_tokenRouteMismatchRefused`, `test_bridge_gatewayShortPullRefused` |
| SA-13 | QuantumAuth pool: PQ signature does not cover the action | Refuted: the signed message includes `pub`, which includes the context, which includes `keccak256(data)` | `test_quantumAuth_pqSignatureCoversActionData` |
| SA-14 | Oversized data to grief relayers / blow up gas | Refuted: 1 KiB cap in the pool, the relayer schema, and the SDK | `test_actionDataLengthBounded`, relayer tests |
| SA-15 | Output-precommitment front-run (as RT-09) | **Accepted (Low)**: griefing only; costs the attacker a deposit fee; the note stays unspent | analysis |
| SA-16 | Notes created by an action cannot be ragequit (depositor = adapter), so funds are stuck if the ASP never approves them | **Fixed**: exit commitment in the hashed data; the exit owner ragequits through the adapter and gets the full value; nobody else can; a tampered exit breaks the context | §2.5 tests |
| SA-17 | Stray tokens sent to an adapter are stuck | **Accepted (Info)**: no sweep function by design | §5 |
| SA-18 | Batch: one impossible intent blocks the whole batch | Refuted: executor excludes it; it is refunded at once | `test_batch_greedyIntentExcluded_refundedToSourcePool` |
| SA-19 | Batch: front-running one intent's precommitments blocks execution or loses funds | Execution is not blocked (per-intent fallback). **Red team 2 RT2-P-01 (fixed 2026-12-15):** squatting both precommitments left the amount owed forever (`retry` re-uses them); now the exit owner claims it (`claimOwed`) | `test_batch_frontRunOutputPrecommitment_fallsBack`, `test/redteam2/privacy/RT2BatchSwap.t.sol`, `invariant_batchEscrowCovered` |
| SA-20 | Batch: an executor starves `try` deliveries of gas | **Accepted (Low)**: the delivery is marked owed and anyone can `retry`; delay only | analysis |
| SA-21 | Batch: funds stuck when nobody executes | Refuted: `refundExpired` after `REFUND_DELAY` | `test_batch_notExecuted_refundAfterDelay` |

## 7. Residual risks

1. **Exit path for action-created notes (fixed; what remains).** Every note an adapter creates records an exit
   commitment (§2.5), so it can always be ragequit by its exit owner even if the ASP never approves it. What
   remains: (a) the exit owner must keep both the note secrets and `(exitOwner, salt)`; losing either leaves only the
   ASP path; (b) using the exit is public and links `exitOwner` to that note; (c) for a send, the recipient chooses
   the exit, so a sender who builds the receive code for someone else controls that exit; (d) in a QuantumAuth pool
   the ML-DSA key must sign a ragequit naming the adapter; (e) this depends on the pools' label formula
   (`keccak256(SCOPE, depositNonce) mod r`); a pool type that changes it needs a matching change here.
2. **Amount and timing correlation.** The spend and the new note are in one transaction with related amounts. The
   action breaks the link to the depositor, not the link between the old note's pool and the new note.
3. **Setup** (inherits ADR-002): PLONK over the public Hermez Powers of Tau, sound if one of its 54 participants was
   honest; no ceremony is needed and no Omega setup secret exists.
4. **Adapters are trusted code once named in a proof.** A user who names a malicious recipient contract loses the
   amount. The relayer only relays to allowlisted adapters; wallets should do the same.
5. **Bridge-out is tested against simulated ArbSys and gateway contracts only**; the real precompile and gateways
   were not exercised (anvil has no ArbOS precompiles). L1 claim is unchanged (public, ~6.4 days).
6. **Registry dependency.** Adapters trust `PrivacyPoolRegistry.isRegistered`; a registry role that could register a
   malicious "pool" could make an adapter deposit output into it. In the current registry only the factory creates
   pools, so this needs a registry bug; it is worth keeping in mind for any registry change.
7. **Batch mode is a stretch goal** (§2.4): it holds funds between epochs, its anonymity benefit depends on how
   many intents share an epoch, and its per-intent deposits still show each output amount.

## 8. How to run

Deployment: the four contracts are part of the mainnet deploy scripts, gated by `privacy.shieldedActions.deploy`
(off in the template). See `docs/deployment/mainnet-runbook.md` for the config keys, the external-address probes,
the read-only verification checks and the fork dry run, which also performs a deposit, a shielded swap with a real
proof and an exit ragequit on the freshly deployed system.


```sh
cd contracts
forge test --match-path 'test/privacy/**'                  # includes real-proof shielded-action tests
node test/privacy/scripts/shielded-prover.cjs fixtures     # regenerate test/privacy/fixtures/shielded_fixtures.json
# local fork of 4663 (nothing is broadcast; synthetic addresses; proofs generated at test time via ffi)
anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8945 &
OMEGA_SHIELDED_FORK=1 forge test --match-path test/fork/ShieldedSwapFork.t.sol --fork-url http://127.0.0.1:8945 --ffi -vv
```

Fork result (2026-12-14, latest block at run time): a 0.0995 WETH note was spent; after a 0.0005 WETH relay fee, 0.099 WETH went
into the real WETH/USDG 0.05 % pool through SwapRouter02 and became a 141.68 USDG note; the Omega fee landed in the FeeCollector; the
adapter held nothing afterwards; withdraw + swap + deposit used about 2.09M gas (with the exit commitment recorded). The USDG pool's ASP root was never
set, and the exit owner then ragequit the full USDG note through the adapter.
