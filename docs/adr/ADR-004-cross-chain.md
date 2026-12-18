# ADR-004 — Omega cross-chain infrastructure: canonical messaging first, no custodial reserve, verified intents later

- Status: **Accepted for implementation** (2026-12-15). Feature state: `local_implementation` (built and tested,
  **not deployed**; registry label Launching soon). Implementation decisions: §12. Code: `contracts/src/xchain`,
  docs `docs/xchain.md`. Mainnet release follows the gates in §10.
- Owner: DEX + cross-chain track
- Related: `docs/chain-support-matrix.md` (bridges), `docs/adr/ADR-003-dex.md`, `docs/settlement-policy.md`,
  `contracts/README.md#economics`, product requirements §13.3 and §13.5.

## 1. Context and scope

product requirements §13.3 says to build the public cross-chain adapter first, on validated test networks. An own bridge
gets a protocol design, independent review requirements and a testnet build only once its trust model, message
verification, custody and accounting are validated. It must never use a single hot key as reserve custody, and it
must never claim privacy between public chains.

In this ADR, "own cross-chain infrastructure" means Omega contracts that move value or instructions between
Robinhood Chain (4663; testnet 46630) and other chains: Ethereum L1 first, then Arbitrum One and other EVM L2s. It
does **not** mean an Omega-run validator set. Omega does not have the security budget to be a verifier of last
resort, and §3 explains why we would not want to be.

**Privacy:** none. Both legs of every transfer are public on their chains. A cross-chain transfer can be linked by
amount, time, address and message id. Omega never describes a bridge transfer as private.

## 2. Security model

A bridge is exactly as safe as (1) the mechanism that convinces the destination that a source event happened and
is final, and (2) whoever can move the assets that back the destination-side claim. We write the model as "who can
make the destination release or mint value?":

| Path | Who can forge a release | Cost to corrupt | Liveness depends on |
| --- | --- | --- | --- |
| Canonical Arbitrum messaging (Ethereum ↔ 4663) | Only someone who can break Ethereum consensus or the rollup's fraud-proof system, **or the chain owner's upgrade keys** for the rollup / bridge contracts (Orbit chains are upgradeable by their owner; the key-holder set for 4663 is **not verified**). | Ethereum security, bounded by the upgrade-key trust | Sequencer (with force-inclusion via the delayed inbox after the delay), validators posting assertions |
| Chainlink CCIP | The committing DON plus the independent Risk Management Network (RMN) | Corrupting two independent node sets | Chainlink operations; lane availability. **Is 4663 a supported CCIP chain? Not verified.** |
| LayerZero v2 | The app-configured DVN set (X required + Y-of-N optional). The executor cannot forge. | Depends entirely on the DVNs Omega picks. The **default config is controlled by LayerZero and must not be relied on.** | DVNs plus executor. **Endpoint on 4663 not verified.** |
| Hyperlane | The app-chosen ISM (multisig, aggregation or routing ISM). Omega can deploy Hyperlane permissionlessly. | Depends on the ISM. An aggregation ISM can require multiple independent ISMs. | Relayer plus validators. **Mailbox on 4663 not verified.** |
| Omega-run multisig or oracle | The signer set | Usually far below value at risk | Omega ops — **Rejected.** |

Additional platform-level trust on 4663, regardless of path: the sequencer (censorship or reordering, with the
force-inclusion escape hatch), ArbOS upgrades by the chain owner, and the Robinhood L2 gateway contracts.

## 3. Economic model

- **Value at risk (VaR) bound.** Per asset and per route, the destination enforces **rate limits** (a rolling
  window cap and a per-message cap). The on-chain window is a linearly refilled token bucket, so the worst case
  in any 24 hours is just under twice the window cap. The cap is sized so that `VaR ≤ cost to corrupt the verifier set` and
  `VaR ≤ the amount Omega could make whole`. Without a quantified cost-to-corrupt, caps stay at testnet values.
- **No Omega reserve.** Omega does not pre-fund a pool that it controls. Fast transfers use an **intent / relayer**
  model: an independent relayer (Omega may run one) fronts funds on the destination and is repaid from the user's
  escrow on the source **after** a verified message attests the fill. Relayers bear the reorg and finality risk
  and price it into their fee. Users bear only "intent not filled before expiry → refund to the source address".
- **Who pays what:**
  - gas on both chains: user, or the relayer, priced into the quote;
  - provider or relayer fees: pass-through, **not Omega earnings** (§02);
  - an Omega bridge service fee, if approved, is quoted explicitly in the source asset, collected on the source chain
    through a bridge fee adapter into the FeeCollector with `receiptId = keccak256(chainid, messageId)`, and refunded
    through `FeeCollector.refund` if the transfer is refunded before settlement.
- **Wrapped assets:** Omega will **not** issue its own wrapped tokens. Destination assets are either canonical
  gateway tokens (the Arbitrum token bridge) or the relayer's native inventory (intent model). This avoids
  minting unbacked supply.

## 4. Message protocol decision

1. **Ethereum ↔ 4663: canonical Arbitrum messaging.** L1→L2 uses retryable tickets via the Delayed Inbox
   `0x1A07…7a2D`. L2→L1 uses `ArbSys.sendTxToL1` (`0x…64`) and execution at the Outbox `0xf0ce…3DE9` after the
   challenge period (~7 days per the docs). This is the only path whose security does not add a third-party
   verifier, and it is the settlement backstop for every other route.
2. **Fast routes (later): an intent model whose relayer repayment is settled by verified messages.** For
   L2↔L2 repayment, the verifier is an **aggregation of two independent verification networks**, for example a
   Hyperlane aggregation ISM over {CCIP-attested root, LayerZero DVN set}, or the equivalent dual check written in
   the settlement contract. A single third-party network is not enough for repayment above the testnet caps.
3. **Rejected:** an Omega multisig or oracle bridge, an optimistic bridge with an Omega-only watcher set, and any
   design where one hot key can move pooled user funds.

The exact provider set follows from verification: which of CCIP, LayerZero and Hyperlane are actually deployed for 4663 and
46630, with what configuration, terms and security review history. Each must be verified with the same D/C evidence standard
as `docs/chain-support-matrix.md`.

## 5. Custody

- **Source escrow** (intent model): user funds sit in a non-upgradeable escrow keyed by `intentId`. The only exits
  are (a) release to the relayer after a verified fill attestation, or (b) refund to the user's source address
  after expiry plus a proof-free timeout. There is no admin withdraw and no sweep.
- **Canonical route:** Omega holds nothing. The user interacts with the gateway router; Omega's adapter only builds
  calldata, plus an optional fee adapter call in the same transaction.
- **Pause:** a guardian may pause *new intake* only. Refunds, verified releases and canonical claims continue. This
  is the same pause scope as the FeeCollector.
- **Keys:** roles must be held by a multisig with documented signers and a timelock on configuration (verifier set, caps
  up, new routes). Caps can be lowered and routes paused immediately. No production role sits on a single key.

## 6. Replay and reorg protection

- `messageId = keccak256("OMEGA_XCHAIN_V0", srcChainId, srcContract, dstChainId, dstContract, srcNonce, payloadHash)`.
  The destination stores `executed[messageId]` and rejects duplicates. The source nonce is strictly increasing
  per (src contract, dst chain).
- Messages are domain-separated by both chain ids and both contract addresses, so they cannot be replayed on
  forks, on testnet ↔ mainnet, or on a redeployed contract.
- Verified-message handlers are idempotent. A retry of an already-executed message is a no-op. A retry with a
  different payload under the same id is impossible by construction.
- **Reorgs:** the protocol acts only on **finalized** source events (§7). Fast paths move the reorg risk to the
  relayer, who fronted their own funds; protocol escrow releases still wait for finality.

## 7. Finality handling

| Chain | "Finalized" used by Omega | Typical delay | Notes |
| --- | --- | --- | --- |
| Robinhood Chain 4663 | RPC `finalized` block tag (batch posted and the Ethereum block finalized) | Core packages measured `finalized` lagging `latest` by ~9.2k blocks / ~950 s (2026-12-14) | Soft confirmations (sequencer) are never final for value release. |
| Ethereum L1 | `finalized` tag (2 epochs) | ~13 min | — |
| 4663 → L1 via Outbox | Assertion confirmed after the challenge period | ~7 days + claim tx | UI state `claim-required` until the user (or anyone) executes the Outbox message. |
| L1 → 4663 retryable | Auto-redeem on L2; if it fails, **manual redeem within 7 days**, otherwise the ticket expires | ~10 min | UI state `redeem-required` with a countdown. |

## 8. Failure recovery

State machine for each transfer, persisted with chain-specific transaction ids on both sides:

```
Initiated ─(src finalized)─▶ SourceFinal ─(message verified on dst)─▶ Executed
    │                            │                                     
    │                            ├─(dst call failed, retryable)─▶ ExecutionFailed ─(retry)─▶ Executed
    │                            └─(retryable ticket not redeemed in 7d)─▶ Expired (canonical L1→L2: value may be lost; UI warns early)
    └─(intent not filled by expiry)─▶ RefundAvailable ─(user/anyone)─▶ Refunded
Unknown: the indexer cannot determine the state → shown as "Unknown — do not resend", with provider links.
```

- A transfer is never "complete" before destination settlement is final (§13.3).
- Manual paths (redeem retryable, execute Outbox, claim refund) are permissionless and documented in a runbook.
  Omega's keeper may run them, but never needs any privilege to do so.
- Incidents: lower the caps to 0 (immediate), pause intake, publish the incident. Verified releases continue.

## 9. Accounting

- Per chain, per asset, per route: `escrowed_src = released_to_relayers + refunded + in_flight`. The invariant is
  checked by the indexer and, in the PoC, by Foundry invariants on two simulated chains.
- Omega's bridge fee is separate from the escrow: its own receipt, its own product id
  (`omega.product.bridge.*`) and no conversion across assets.
- Provider and relayer fees and gas are reported as pass-through, never as revenue.
- No double counting: a canonical-route transfer that an intent later fills is a separate record.

## 10. Gates

| Gate | Requirement |
| --- | --- |
| X-1 | Verified for each provider: deployed addresses on 4663 / 46630 (D + C), terms, security reviews, config ownership |
| X-2 | The trust model and caps in this ADR approved by the founder |
| X-3 | Testnet PoC (§11) passes, including failure drills |
| X-4 | **Independent review by a reviewer with bridge experience** (not an internal review), findings fixed, re-review |
| X-5 | Monitoring + runbook live; bug bounty scoped |
| X-7 | Founder approval for mainnet, with mainnet caps set to the testnet-proven VaR bound |

## 11. Testnet PoC plan

1. **Local, two anvil chains** (31337-A, 31337-B) with a mock verifier that has an explicit "attested" switch.
   Build: source escrow, destination settlement, relayer fill and the refund path. Foundry tests cover replay,
   cross-domain replay, double fill, expiry, partial failure and rate limits, plus an invariant campaign for §9.
2. **Canonical route on testnets:** the Robinhood testnet 46630 parent chain must be verified first (docs say
   Arbitrum Orbit; the parent network for 46630 is **not verified by us**). Exercise retryable creation, failed
   auto-redeem followed by manual redeem, and L2→L1 `sendTxToL1` through to Outbox execution after the testnet
   challenge period.
3. **Second verifier:** add one third-party network (whichever passes X-1 first) behind the aggregation check.
   Prove that the destination rejects a message attested by only one network.
4. **Failure drills:** pause intake while messages are in flight, cut a cap mid-window, a relayer that never fills,
   and a destination revert.

Each step records the commands run and their results.

## 12. Implementation decisions (2026-12-15)

This section records the choices §1–§11 left open. They are implemented in `contracts/src/xchain`
(`OmegaXChainEndpoint` + `…L2` / `…L1`), `packages/chain/src/xchain.ts`, `packages/security` and `apps/web`. The
full description is in `docs/xchain.md`.

1. **Scope of the first route.** Robinhood Chain 4663 ↔ Ethereum only, intent model (§3), with the **canonical
   Arbitrum messaging as the only verifier** (§4.1). The verified message is the settlement of every transfer, not
   just a backstop. The second verification network for fast L2↔L2 routes (§4.2) follows provider verification (X-1),
   and the endpoint's transport is a separate subclass so it can be added without touching escrow logic.
2. **One contract per chain, both roles.** Each endpoint is source escrow *and* destination settlement for its route.
   The transport is a small subclass: the L2 sends with `ArbSys.sendTxToL1` and accepts `msg.sender ==
   alias(peer)`; the L1 sends with `Inbox.createRetryableTicket` (paid by the caller) and accepts `msg.sender ==
   Inbox.bridge()` with `Outbox.l2ToL1Sender() == peer`.
3. **Messages.** There are only two kinds, sent by the destination: FILLED(intentId, repayTo) and
   CANCELLED(intentId). Message id per §6 (tag `keccak256("OMEGA_XCHAIN_V0")`). The outbound nonce increases
   per endpoint; with one peer that is per (source contract, destination chain). Intent id =
   `keccak256(abi.encode(keccak256("OMEGA_XCHAIN_INTENT_V0"), intent))`, where the intent includes both chain ids,
   both endpoints and the source intake nonce.
4. **Refund paths.** A *verified* refund: after the fill deadline anyone calls `cancelExpired` on the destination,
   which closes the intent there for good and sends CANCELLED. A *proof-free* refund: anyone, on the source, after
   `fillDeadline + REFUND_GRACE`. `REFUND_GRACE` is immutable, within [8 d, 30 d], and set to 10 d. 8 days covers
   the slowest verified path (L2→L1 challenge period plus execution, and the 7-day retryable lifetime), so an honest
   relayer always has time to deliver FILLED first. A FILLED message that arrives after a proof-free refund pays
   nothing: that is the relayer's risk (§3).
5. **Omega fee only on delivery.** The fee is fixed at `open` (governed product `BRIDGE_XCHAIN`, ≤ 1 %, ≤ the
   user-signed `maxFeeBps`) and held in the escrow. It is paid to the fee sink only on a verified release. A
   refunded transfer returns the full amount, fee included. This replaces the "collect at intake, refund through
   `FeeCollector.refund`" path of §3: no FeeCollector role is involved, and there is no cross-contract refund to
   reconcile. Fees accrue in the endpoint and anyone can flush them to the sink (aggregated, like `OmegaFeeSink`).
6. **Fee product and sink, as an add-on.** The core contracts were being deployed while this was built, so the
   bridge changes no core contract. `BRIDGE_XCHAIN` is added to the deployed `OmegaFeeConfig` through its normal
   `setFee` (new product → timelock) + `applyFee`. On 4663 the sink is the deployed bridge `OmegaFeeSink`
   (FeeCollector product `omega.product.bridge.fast.v1`); on Ethereum it is `OmegaL1FeeForwarder`. §9's "own product
   id" is met by the fee-table product `BRIDGE_XCHAIN` and the endpoint's own release / flush events. The
   FeeCollector receipt product is shared with the other bridge fees, an accepted simplification that avoids a
   role-holder `registerProduct` step.
7. **Peer = the verifier set, set once.** The peer is either given at construction (the second side, when the first
   exists) or proposed by the owner and active after `CONFIG_DELAY` (≥ 1 d, set to 2 d). After that it can never
   change: a different verifier set means a new deployment. The guardian can cancel a pending proposal. Intake is
   closed while there is no peer.
8. **Limits (§3 VaR bound).** Per asset: a per-transfer cap and a token bucket (`perWindow` capacity, refilled
   linearly over 24 h; over any time T intake ≤ perWindow + T·perWindow/24 h). Assets without limits are refused.
   Decreases are immediate (owner or guardian; 0/0 disables an asset). Increases wait `CONFIG_DELAY`. The launch caps
   are testnet-sized (0.5 ETH / 5 ETH per day; USDG 1,000 / 10,000), pending gate X-2.
9. **Pause scope** as §5: owner or guardian pauses `open` only. Fills, cancels, messages, refunds, claims and fee
   flushes are never paused. Only the owner unpauses.
10. **Payouts never block settlement.** A release or refund that the recipient refuses (a contract that rejects ETH,
    a blocked token address) becomes a claimable credit instead of reverting the message.
11. **Exact amounts.** Fee-on-transfer and rebasing behaviour is refused on intake and on fills, by checking balance
    deltas.
12. **No relayer network yet.** The user names the minimum the recipient gets (the app proposes net minus a small
    relayer margin). If nobody fills it, it is refunded in full. A relayer quote API is future work. Omega may run a
    relayer, which needs no privilege.
13. **Roles.** Owner and guardian are constructor arguments (`roles.xchainOwner` / `roles.xchainGuardian`; the
    founder's wallet for now, as for the core). The deployer never holds a role. Owner transfer is two-step.
14. **§11 status.** Step 1 (two simulated chains, mock verifier, invariants) is done in Foundry
    (`test/xchain/*`), with the real messaging contracts on mainnet forks of both chains (`test/fork/XChainFork.t.sol`)
    instead of an anvil pair. Steps 2–4 (testnet 46630, second verifier, failure drills on testnet) are the next steps.
