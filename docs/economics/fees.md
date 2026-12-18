# Omega fees

Status: local implementation, tested locally, on a local fork of Robinhood Chain (4663) and (Ethereum-side fee
contracts) on a local fork of Ethereum. **Deployed on Robinhood Chain mainnet 2026-12-15** (OmegaFeeConfig
`0x63380b032F05Cfe174beb0e70C843870C8F67aD2`, plan `0xe5ce27c7…6ea1e9`); every rate below was set at construction and
is active (no change queued; increases wait 48 h). Starting values of the first six products were approved by the
founder on 2026-12-14; the seven fee-wrapper products (§8, founder decision "we take our fee on everything",
2026-12-15) were proposed starting values and are the live rates since deployment; the fee owner can change them on
`/fees`.

What is charged today (2026-12-18): swaps, shielded swaps, privacy-pool deposits, private sends and bridge-out, Across
deposits from 4663 (Omega's own `OmegaAcrossFeeWrapper`), official (canonical) bridge withdrawals from 4663
(`OmegaCanonicalWithdrawFeeWrapper`), Relay routes from 4663 (`OmegaRelayFeeWrapper`, `BRIDGE_FAST`, live since
2026-12-18, `docs/relay-fee.md`), and the client-layer fees (§8.4–§8.6). **Launching soon** (planned): the
Ethereum-side fee contracts (fees on deposits and claims from Ethereum; plan `0x3bc6f7a3…906698`). The Omega bridge (`BRIDGE_XCHAIN`) is not deployed either (Launching soon, `docs/xchain.md`).

Omega can adjust all of its fees through one governed on-chain fee table, `OmegaFeeConfig`
(`contracts/src/economics/OmegaFeeConfig.sol`). The table has rules that nobody can change, fee income always goes
to the FeeCollector (live), and users are never charged more than they saw. The 40 / 50 / 10 split out of the
FeeCollector is Launching soon (it starts once the $LOCK buyback contracts are deployed).

## 1. Products and starting fees

| Product id (`keccak256(name)`) | What | Starting fee | Charged by | Money goes |
| --- | --- | ---: | --- | --- |
| `SWAP_STANDARD` | Public swap | 0.30 % | swap adapter (universal adapter; the legacy `OmegaSwapFeeAdapter` has a fixed 0.30 %, see §6) | FeeCollector (DEX product) |
| `SWAP_STABLE` | Swap where both tokens are on the stable list (USDG at launch) | 0.10 % | swap adapter, via `swapFeeBps(tokenIn, tokenOut)` | FeeCollector |
| `SWAP_SHIELDED` | Swap paid from a privacy-pool note (total fee) | 0.50 % | `ShieldedSwapAdapter` surcharge + legacy adapter fee (§3.2) | privacy `OmegaFeeSink` → FeeCollector, and FeeCollector (DEX product) |
| `POOL_DEPOSIT` | Privacy-pool deposit | 0.25 % | the pool, read live (§3.1) | pool → `flushFees` → privacy `OmegaFeeSink` → FeeCollector |
| `RELAY_MARGIN` | Private send and private bridge-out, on top of network cost | 0.10 % | `ShieldedSendAdapter` / `ShieldedBridgeAdapter` | privacy `OmegaFeeSink` → FeeCollector. The relayer gets network cost only (§3.3) |
| `BRIDGE_FAST` | Fast bridge through Relay | 0.10 % | partner app fee (Relay) (§3.4) | `feeRecipient` → bridge `OmegaFeeSink` → FeeCollector |
| `BRIDGE_OFFICIAL` | Official bridge, both directions (Robinhood Chain ↔ Ethereum) | 0.10 % (proposed) | `OmegaCanonicalWithdrawFeeWrapper` on 4663; `OmegaL1BridgeFeeWrapper` on Ethereum (Ethereum fee table) (§8.2, §8.3) | bridge `OmegaFeeSink`; from Ethereum via `OmegaL1FeeForwarder` → bridge `OmegaFeeSink` |
| `BRIDGE_ACROSS` | Fast bridge through Across | 0.10 % (proposed) | `OmegaAcrossFeeWrapper` (4663; optional Ethereum instance) (§8.1) | bridge `OmegaFeeSink` (from Ethereum via the forwarder) |
| `BRIDGE_XCHAIN` | Omega bridge (own intent bridge, 4663 ↔ Ethereum; `docs/xchain.md`) | 0.10 % (proposed) | `OmegaXChainEndpointL2` / `…L1`: fixed at `open`, held with the escrow, taken **only on a verified delivery** (a refund returns it) | bridge `OmegaFeeSink` on 4663; `OmegaL1FeeForwarder` on Ethereum. **Add-on product:** not in the core table at deployment; the fee owner adds it with `setFee` (new product, waits the timelock) + `applyFee`; 0 until then |
| `STEALTH_SEND` | Send to a stealth address | 0.10 % (proposed) | `OmegaTransferFeeRouter.sendStealth` (§8.4) | payments `OmegaFeeSink` |
| `PUBLIC_SEND` | Ordinary send through Omega | 0 (product exists, configurable) | `OmegaTransferFeeRouter.send`; at 0 the app sends straight from the wallet (§8.4) | payments `OmegaFeeSink` |
| `HOODLOCK_LOCK` | HoodLock lock made in Omega | 0.10 % of the locked amount (proposed) | separate transfer in the same wallet batch, in the locked token (§8.5) | payments `OmegaFeeSink` |
| `VAULT_CREATE` | Vault creation (on the initial funding) | 0 (product exists, configurable) | separate transfer in the creation flow (§8.6) | payments `OmegaFeeSink` |
| `VAULT_WITHDRAW` | Withdrawal from a vault made in Omega | 0.10 % (proposed) | a second device-signed vault transfer in the same review (§8.6) | payments `OmegaFeeSink` |

No Omega fee (no product id): security checks. Every other money-moving product has a product id; a product at 0
still exists, so raising it later goes through the timelock like any increase.

The list in code: `packages/domain/src/fees.ts` (plain data, also used by the marketing site) and
`packages/chain/src/fees.ts` (product ids, ABI, reader, fee-owner call builder). A test pins the ids to
`cast keccak <name>` and the starting values to `contracts/deploy/mainnet.config.template.json`.

## 2. Rules fixed in the contract

| Rule | Value | Why |
| --- | --- | --- |
| Hard ceiling, every product | 100 bps = 1.00 % (`MAX_FEE_BPS`), checked when queued and when applied | No governance mistake or key compromise can charge more than 1 %. |
| Decrease (lower or equal, known product) | applies immediately | Lowering a fee only helps users. |
| Increase, or first rate of a new product | queued; anyone may `applyFee` once `timelock` has passed; owner or guardian may `cancelFee` | Every rise is public for at least the timelock before it can bind anyone, which is far longer than any quote lives. |
| Timelock | default 48 h, always within 24 h – 14 d | |
| Lengthen timelock | immediate | More notice only helps users. |
| Shorten timelock | queued behind the current timelock | Otherwise the owner could shorten it and raise a fee at once. |
| Emergency | `zeroAll()` (owner or guardian): every product to 0 and every queued increase cancelled | Restoring fees afterwards is an increase, so it waits the timelock again. |
| Stable list (for `SWAP_STABLE`) | adding a token: immediate (lowers fees); removing: queued behind the timelock (raises fees) | Same rule as fees. Bounded at 32 tokens; products bounded at 32. |
| Owner | `roles.feeOwner`, the fee owner: today the founder's own wallet (`0xE5f3…c12c`); two-step transfer (`transferOwnership` + `acceptOwnership`) if it moves | |
| Guardian | `roles.feeGuardian`: can only `zeroAll`, `cancelFee`, `cancelStableRemoval` | Fast brake with no power to raise anything. |
| `feeRecipient` | immutable; where off-chain partners pay `BRIDGE_FAST` | |

Events: `FeeIncreaseQueued` (queue), `FeeSet` (immediate change and apply), `FeeChangeCancelled` (cancel),
`AllFeesZeroed`, `TimelockSet`, `TimelockDecreaseQueued` / `Cancelled`, `StableAdded`, `StableRemovalQueued` /
`Cancelled`, `StableRemoved`, `ProductAdded`, `GuardianSet`, ownership events. The app reads `pendingFee(product)`
to show announced changes.

Tested: `contracts/test/economics/OmegaFeeConfig.t.sol` (unit and fuzz), `invariant/OmegaFeeConfigInvariant.t.sol`
(fee never above the cap; an increase never takes effect before its timelock; decreases are immediate; timelock
always in bounds), `OmegaFeeWiring.t.sol` (every consumer), `test/fork/MainnetDeployDryRun.t.sol`
(`test_dryrun_fees_tableTimelockAndFlow` on the deployed system).

## 3. How each product reads and charges its fee

### 3.1 Privacy-pool deposit (`POOL_DEPOSIT`): live read, chosen trade-off

Pools created by a governed `PrivacyPoolRegistry` (constructor `feeConfig != 0`) have
`FEE_CONFIG = OmegaFeeConfig` and `FEE_SINK = the privacy OmegaFeeSink`, and must be created with
`vettingFeeBps = 0`. `deposit` calls `depositFeeBps()`, which reads `feeBps(POOL_DEPOSIT)` live:

- **Why live, not a per-pool snapshot.** Pools are immutable and permissionless; a snapshot would freeze old rates
  in every existing pool, so a fee DEcrease (or the emergency `zeroAll`) would never reach them. Reading live makes
  decreases and the emergency switch work everywhere at once, and the 48 h timelock still announces every increase.
- **Bounded.** The result is clamped to the pool's own 100 bps ceiling, so even a broken config cannot charge more.
- **Fail-open.** If the config call reverts or returns garbage, the fee is 0, so deposits never get stuck.
- **What the depositor signs.** A deposit is a plain transaction (no proof), shown with the fee before signing; the
  fee can only have risen if an increase was announced 48 h earlier.
- Fees stay in the pool (`accruedFees`) until anyone calls `flushFees()`, which sends them to the privacy sink;
  anyone then calls `OmegaFeeSink.flush(asset)` to turn the sink's whole balance into one FeeCollector receipt.
  Aggregating many deposits into one receipt avoids a per-deposit public link from the FeeCollector.
- Not governed: pools created by a registry without a fee config keep the old per-pool `vettingFeeBps`.

### 3.2 Shielded actions: fee bound in the proof (`maxFeeBps`)

Swap, send and bridge payloads end with `uint16 maxFeeBps`. `Withdrawal.data` is part of the spend proof's
context, so the user proves the highest fee they accept. The adapter charges the CURRENT rate and reverts with
`FeeAboveSigned(current, max)` (the note stays unspent) if the rate is higher. A queued increase therefore cannot
bind an action proved before it; a decrease passes straight through. Defaults in the SDK and web app = the starting
rates (swap 50, send 10, bridge 10); pass the live rate the user saw.

- **Shielded swap** (`SWAP_SHIELDED` = total): the legacy `OmegaSwapFeeAdapter` takes its immutable `FEE_BPS`
  (30) into the FeeCollector; `ShieldedSwapAdapter` takes the surcharge `SWAP_SHIELDED − FEE_BPS` (20 at launch) in
  the input asset first, to the privacy sink. `feeSplitBps()` returns `(surcharge, adapter, effective)`. Effective
  is never below the adapter's own fee (e.g. after `zeroAll` the swap still pays 0.30 % through the immutable
  adapter); the deploy check requires `FEE_BPS ≤ SWAP_SHIELDED`.
- **Private send** (`RELAY_MARGIN`): taken from the amount before the note or stealth payment is made; stealth
  announcements carry the net amount.
- **Private bridge-out** (`RELAY_MARGIN`): taken before the bridge call.
- **Batch swap** (`ShieldedBatchSwap`, deployed but not offered on 4663): stays on the legacy adapter fee only, no governed
  surcharge and no `maxFeeBps`.

Fees stack where two products apply, and the app shows both:

| Action | Omega fees |
| --- | --- |
| Deposit into a private balance | 0.25 % |
| Private swap | 0.50 % + 0.25 % deposit into the output pool (the new note) |
| Private send to a note | 0.10 % + 0.25 % deposit into the recipient's pool |
| Private send to a stealth address | 0.10 % |
| Private bridge-out | 0.10 % (Ethereum claim gas separate) |

### 3.3 Relayer (`RELAY_MARGIN`)

The relay margin is not paid to the relayer. The send / bridge adapter takes it on chain and pushes it to the
privacy sink, so it reaches the FeeCollector without trusting the relay operator. `relayFee` (to the relayer's
`feeRecipient`) covers network cost only. `GET /v1/quote` returns `relayFeeCovers: "network_cost_only"` and
`omegaFee: { product: "RELAY_MARGIN", bps, source }`, read live from `OmegaFeeConfig` when
`RELAYER_FEE_CONFIG` is set (`bps: null` when it is not configured or cannot be read; the adapters enforce the
rate anyway). See `docs/relayer.md`.

### 3.4 Fast bridges (`BRIDGE_FAST`)

| Partner | Integrator fee support | What Omega does |
| --- | --- | --- |
| Relay | Keyless `POST /quote` accepts `appFees: [{ recipient, fee: "<bps>" }]` and reports `fees.app`. Fees accrue to an off-chain balance per recipient wallet, claimed with `POST /app-fees/{wallet}/claim`. The keyless `/quote` is deprecated (retired 2027-02-23); `/quote/v3` takes the same request with an API key. | `quoteRelay(r, { appFee })` adds the fee; the quote is refused if `fees.app` is above what Omega asked for, or if an app fee appears that Omega did not ask for. The route comparison shows the total and "includes Omega fee". |
| Across | The keyless `/suggested-fees` endpoint used by Omega has no app-fee field. App fees need the Swap API (`appFee`, `appFeeRecipient`) or `/v1/quotes` (`appFeeBps`) with an integrator API key Across activates; payouts are monthly. | Not used. Omega takes `BRIDGE_ACROSS` itself through its own `OmegaAcrossFeeWrapper` (§8.1): no key, no off-chain custody, paid on chain in the same transaction. The app quotes Across on the net amount and the route comparison shows the total including the Omega fee. |
| Official bridge | n/a | `BRIDGE_OFFICIAL` through the official-bridge wrappers (§8.2, §8.3). |

The fee is requested only when the live on-chain table exists (`bridgeAppFee` in `apps/web/src/flows/fees.ts`):
before deployment no Omega fee is added to any bridge quote. Recipient = `OmegaFeeConfig.feeRecipient`. Because a
Relay balance must be claimed by the recipient wallet, set `fees.bridgeFeeRecipient` in the deploy config to a
wallet of the fee owner before enabling Relay app fees (default: the bridge `OmegaFeeSink`, suitable only for partners
that pay on chain). That wallet claims and sends the proceeds to the bridge sink; anyone flushes it into the
FeeCollector. This claim step is an off-chain trust point (§7).

**Update 2026-12-16.** The live `feeRecipient` is the bridge `OmegaFeeSink` (a contract), so Relay app fees are not
requested at all. Instead, the add-on `OmegaRelayFeeWrapper` (live since 2026-12-18;
`docs/relay-fee.md`) charges
`BRIDGE_FAST` on chain. It deposits exactly the Relay order amount for the user, who stays Relay's depositor, takes the
fee on top, and sends it to the bridge sink. There is no off-chain claim and no trust point. The apps switch to it only
once `relayFeeWrapper` is in the deployments file.

## 4. Where the money goes

```
swap adapters ───────────────────────────────────────────┐
ShieldedSwap surcharge ─┐                                │
ShieldedSend / Bridge ──┼─> privacy OmegaFeeSink ─flush─>│
pools ─flushFees────────┘                                │
Relay app fees ─claim (fee owner)───┐                    ├─> FeeCollector ─> RevenueRouter 40 / 50 / 10
Across / official-bridge wrappers ───┼─> bridge OmegaFeeSink ─flush─>│
Ethereum wrappers ─> OmegaL1FeeForwarder ─canonical bridge─┘         │
stealth / public sends, HoodLock, vault fees ─> payments OmegaFeeSink ─flush─>┘
```

Live today: everything up to the FeeCollector on 4663 (Relay app fees are not used; the Ethereum wrappers and the
forwarder are not deployed yet). The RevenueRouter 40 / 50 / 10 step is Launching soon.

`OmegaFeeSink` (`contracts/src/economics/OmegaFeeSink.sol`) has no owner and no withdraw: anyone can only
`flush(asset)`, which sends the whole balance to the FeeCollector as one receipt under its product
(`omega.product.privacy.fees.v1` / `omega.product.bridge.fast.v1` / `omega.product.payments.fees.v1`). The split
is unchanged. An asset the AssetRegistry does not list as a fee asset (for example a long-tail token locked in
HoodLock) stays in its sink until it is listed; it cannot leave any other way.

## 5. Admin and public display

- **Fees (admin)**, web app `/fees` (linked from Transparency): current fees, announced changes with a countdown,
  and a form that PREPARES `setFee` / `applyFee` / `cancelFee` / `zeroAll` / `setTimelock` calls and a Safe
  Transaction Builder file. It never signs or sends.
- **Public**: Transparency page section "Fees" and marketing `/proof` "Fees": current fees and the notice line
  "Fee changes are announced 48 hours ahead." On a chain without a fee table both show the approved starting values,
  labelled as not charged there; on 4663 they read the live table.

## 6. Legacy `OmegaSwapFeeAdapter`

The first DEX adapter (`contracts/src/dex/OmegaSwapFeeAdapter.sol`, ADR-003) stays immutable with its fixed
`FEE_BPS` (30 in the config). It is marked legacy: it is not governed by the fee table, it is still used under the
shielded swap and the batch swap, and new public swap paths read `SWAP_STANDARD` / `SWAP_STABLE` from the table.

## 7. Trust points and limits

- The fee owner can raise any fee to at most 1 %, with 48 h public notice (or as configured, ≥ 24 h).
- Live-read pool fees: a deposit signed during an announced increase window pays the rate at execution, at most
  the announced one. Shown in the app before signing.
- Relay app fees (not used today) would be custodied by Relay until claimed by the fee owner, then deposited by hand.
- The marketing site has no chain access; its fee table shows the starting values until it is wired to the API.
- Every fee wrapper can be bypassed: a user who calls Across, ArbSys, the gateways, the announcer or HoodLock
  directly pays no Omega fee. The wrappers make the fee part of the Omega flow, not a toll on the third party.
- HoodLock and vault fees are client-layer (a separate transfer the user signs); nothing on chain ties them to the
  lock or withdrawal (§8.5, §8.6).
- Ethereum-side fees reach the FeeCollector only after someone flushes the `OmegaL1FeeForwarder` and the canonical
  bridge delivers it (minutes for ETH by retryable; a token flush whose retryable is not redeemed within 7 days is
  lost, so the flusher must watch it).

## 8. Fees on every money-moving product: fee wrappers (2026-12-15)

Founder decision: "we take our fee on everything." Every product below reads its rate from `OmegaFeeConfig` (same
1 % ceiling, same timelock on increases, same emergency `zeroAll`), sends the fee to an ownerless `OmegaFeeSink`
(→ FeeCollector → 40 / 50 / 10), shows it as an "Omega fee" line in the review before signing, and binds a maximum
fee into what the user signs.

### 8.0 Shared rules (`contracts/src/fees/OmegaFeeWrapperBase.sol`)

A fee wrapper sits between the wallet and a third-party contract. In one transaction it:

1. checks the user's `deadline` and that the current rate is not above the user's signed `maxFeeBps` (reverts
   `FeeAboveSigned`; nothing moves) nor above the 1 % ceiling repeated in the wrapper's own code;
2. takes `fee = received × bps / 10 000`, measured from what actually arrived (fee-on-transfer safe), and sends it to
   its sink (`receivePoolFees` records it);
3. forwards the rest with the USER as beneficiary, recipient and refund address;
4. ends with its own balances unchanged and every allowance it granted reset to 0 (reverts `RetainedFunds` /
   `AllowanceLeft` otherwise).

No owner, no admin, no pause, no upgrade, no sweep; a reentrancy lock on every entry point; unsolicited ETH is refused.
Stray tokens sent to a wrapper are never used. A wrapper can always be bypassed, so it can never trap funds. If the
fee table call reverts, the wrapper reverts (fail closed: the user can still use the third party directly).

| Product | Starting value | Why this value |
| --- | ---: | --- |
| `BRIDGE_OFFICIAL` | 0.10 % | Same as the other bridge fees (`BRIDGE_FAST`, `RELAY_MARGIN`); the official bridge has no provider fee, so the total stays far below partner bridges. |
| `BRIDGE_ACROSS` | 0.10 % | Same as `BRIDGE_FAST` on Relay, so the route comparison is fair between partners. |
| `BRIDGE_XCHAIN` | 0.10 % | Same as the other bridges. Charged only on delivery, so a transfer nobody fills costs the user nothing but gas. |
| `STEALTH_SEND` | 0.10 % | Same as a private send to a stealth address (`RELAY_MARGIN`), so a public stealth send is never cheaper than the private one by Omega's choice. |
| `PUBLIC_SEND` | 0 | An ordinary send is a wallet basic; the product exists so it can be turned on later (48 h notice). |
| `HOODLOCK_LOCK` | 0.10 % of the locked amount | Proportional like every other fee and fits the governed bps table; see §8.5 for why not a flat fee. |
| `VAULT_CREATE` | 0 | Creating a vault should not cost more than its gas; the product exists so it can be turned on later. |
| `VAULT_WITHDRAW` | 0.10 % | Same level as sends; never applied to recovery (§8.6). |

All are changed like any other fee on `/fees` (lower: at once; higher: after the timelock).

### 8.1 Across (`OmegaAcrossFeeWrapper`, product `BRIDGE_ACROSS`)

`deposit(AcrossDeposit p, maxFeeBps, deadline)`: the user approves (ERC-20) or sends (ETH) the GROSS amount; the
wrapper takes the fee and calls the pinned SpokePool `depositV3(depositor = msg.sender, recipient = p.recipient, …,
inputAmount = net, …, message = "")`. Across pulls the net amount from the wrapper, but the depositor (the user)
is who Across refunds if nobody fills and who may speed the deposit up. The app quotes Across on the NET amount
(`/suggested-fees?amount=net`) so `outputAmount` matches what is deposited. Messages are not supported.

Verified on a local fork of 4663 against the real SpokePool `0xD29C…7978` (`test/fork/FeeWrappersFork.t.sol`): the
`FundsDeposited` event names the user as depositor (indexed topic) and `inputAmount = net`, for WETH and for native
ETH; the wrapper keeps nothing and its allowance is 0. Across's own integrator fee mechanism (`appFee` in the Swap
API / `/v1/quotes`) needs an API key Across activates and pays monthly off chain; it is not used.

Ethereum → Robinhood Chain over Across: the same contract can be deployed on Ethereum (SpokePool `0x5c7B…35C5`) with
the Ethereum fee table and the `OmegaL1FeeForwarder` as sink. It is part of the Ethereum phase
(`DeployOmegaEthereumFees.s.sol`, `fees.acrossSpokePool`), tested in the Ethereum dry run for wiring only (a deposit
from Ethereum was not run on the Ethereum fork).

### 8.2 Official bridge, Robinhood Chain → Ethereum (`OmegaCanonicalWithdrawFeeWrapper`, `BRIDGE_OFFICIAL`)

- ETH: `withdrawEth(l1Recipient, maxFeeBps, deadline)` → `ArbSys(0x64).withdrawEth{value: net}(l1Recipient)`.
- ERC-20: `withdrawErc20(l1Token, amount, l1Recipient, maxFeeBps, deadline)` → the L2 token the L2GatewayRouter
  maps `l1Token` to is pulled, the fee taken, and `outboundTransfer(l1Token, l1Recipient, net, "")` burns the rest
  from the wrapper (exact, reset allowance to the gateway for custom gateways).

Does the wrapper as `msg.sender` break the claim? No. The L2→L1 message records the wrapper as L2 sender and the user
as destination. `Outbox.executeTransaction` can be sent by anyone with the proof and pays the DESTINATION: for ETH it
calls `l1Recipient` with the value; for tokens the L1 gateway's `finalizeInboundTransfer(token, from = wrapper,
to = l1Recipient, …)` pays `to`. Fork evidence: through the real L2GatewayRouter and WETH gateway on 4663 (with a
local ArbSys stand-in, because anvil has no ArbOS precompiles), the L1 message is `finalizeInboundTransfer(L1 WETH,
wrapper, user, net, …)` to the L1 WETH gateway. The app tracks these withdrawals from the `L2ToL1Tx` event
(caller = wrapper, destination = user), not from the transaction input.

### 8.3 Official bridge, Ethereum → Robinhood Chain (`OmegaL1BridgeFeeWrapper` on Ethereum, `BRIDGE_OFFICIAL`)

Address aliasing is the trap here: `Inbox.depositEth()` credits msg.sender's L2 address, which for a contract is its
ALIAS. A wrapper calling it would strand the user's ETH at the wrapper's alias. The wrapper therefore uses:

- ETH: `Inbox.unsafeCreateRetryableTicket(to = l2Recipient, l2CallValue = net, maxSubmissionCost,
  excessFeeRefundAddress = l2Recipient, callValueRefundAddress = l2Recipient, gasLimit, maxFeePerGas, "")` with
  `msg.value` exactly `net + maxSubmissionCost + gasLimit × maxFeePerGas`. The "unsafe" entry point only skips
  the Inbox's aliasing of the two refund addresses when they have code on Ethereum. They are the user's L2 address on
  purpose, so they must not be aliased (the safe variant would send refunds of a smart-wallet user to an alias nobody
  controls); the full-funding check the safe variant adds is done by the wrapper. `gasLimit ≥ 21 000`, no `1`
  estimation values. The ETH arrives when the ticket is redeemed (auto-redeem normally; anyone may redeem within 7
  days); on expiry the call value goes to the user.
- ERC-20: only tokens the L1GatewayRouter routes to the STANDARD gateway (`0x8500…6da0`):
  `outboundTransfer(token, to = l2Recipient, net, …)`. The L2 token of a standard-gateway token is created
  deterministically, so the deposit cannot bounce back to the L1 sender (the wrapper). Refused: the WETH gateway (its
  retryable carries call value whose expiry refund would go to the wrapper's alias) and custom gateways (an
  unregistered L2 token bounces the deposit back to the L1 sender). For those, and as a general fallback, the app
  uses the direct deposit and takes the Omega fee as a separate transfer to the `OmegaL1FeeForwarder` in the same
  wallet batch.
- Governance: Ethereum cannot read the 4663 table, so the Ethereum phase deploys a second `OmegaFeeConfig` (same
  code and rules, owner = `roles.feeOwner` in `deploy/ethereum.config.json`, the founder's wallet) with `BRIDGE_OFFICIAL` and `BRIDGE_ACROSS`. `/fees`
  must manage both tables (chain 1 and 4663).
- Fees: `OmegaL1FeeForwarder` (ownerless). Anyone calls `flushEth` (a retryable to the 4663 bridge `OmegaFeeSink`,
  unaliased, refunds to the sink) or `flushToken` (standard-gateway tokens to the sink; a bounce-back returns to the
  forwarder and can be flushed again); `unwrapWeth` turns WETH fees into ETH. No other destination exists.

Fork evidence (`FeeWrappersForkL1`, local fork of Ethereum, real Inbox `0x1A07…7a2D` and L1GatewayRouter): the
`InboxMessageDelivered` payload has `to = user`, `l2CallValue = net`, deposit = exactly the ticket cost, both refund
addresses = the user (not aliased), no calldata; a LINK deposit through the standard gateway escrows `net` and its
retryable calls `finalizeInboundTransfer(…, to = user, net)`; WETH is refused; the forwarder's flush ticket pays the
L2 sink. The full Ethereum phase (deploy, verify, behaviour test) runs as step 8 of the fork dry run.

### 8.4 Sends (`OmegaTransferFeeRouter`, `STEALTH_SEND` and `PUBLIC_SEND`)

- `sendStealth(asset, amount, stealthAddress, ephemeralPubKey, viewTag, announceAsset, maxFeeBps, deadline)`: takes
  the fee, transfers the rest to the stealth address, then calls the ERC-5564 announcer `0x5564…5564` itself. The
  metadata is built on chain from what the stealth address actually received (view tag; with `announceAsset` the
  ERC-5564 layout selector + token + amount). In the `Announcement` event `caller` is the router. That is fine for
  scanners: ERC-5564 defines `caller` as msg.sender of `announce`, and the Omega scanner
  (`scanAnnouncementLogs`) filters on the announcer address, the scheme and the stealth address and checks the view
  tag, never `caller`. Fork evidence: the real announcer on 4663 emitted the event with `caller = router`, scheme 1,
  the stealth address topic and the expected data. One transaction instead of two (transfer + announce).
- `send(asset, amount, to, maxFeeBps, deadline)`: public send. `PUBLIC_SEND` is 0, and while it is 0 the app sends
  straight from the wallet (cheaper, no approval) and shows "Omega fee: 0".

### 8.5 HoodLock (`HOODLOCK_LOCK`, client layer)

HoodLock is not ours and is not modified. Its `lock` makes the CALLER the lock owner, so a wrapper would own the
lock (and HoodLock eligibility reads the owner). Locks must stay owned by the user, so the fee is a separate
`token.transfer(payments OmegaFeeSink, fee)` in the same flow: `[approve locker, fee transfer, lock]` as one EIP-5792
`wallet_sendCalls` batch when the wallet supports it, otherwise a separate transaction before the lock. The user signs
the exact fee amount, computed from the live rate. Fee = 0.10 % of the locked amount, in the locked token. A flat fee
was considered: it would need a new non-percentage fee type in the table (with its own ceiling) or an ETH price
oracle; neither is worth it for one product. Trade-off: a long-tail token locked in HoodLock is not a FeeCollector fee
asset, so its fees stay in the payments sink until that token is listed (they cannot leave any other way). Nothing on
chain ties the fee to the lock; a user calling HoodLock directly pays no Omega fee.

### 8.6 Vaults (`VAULT_CREATE`, `VAULT_WITHDRAW`, client layer)

The vault contracts are NOT changed. A fee inside the vault would sit on the path every withdrawal takes, and the
vault's guarantees (PQ-signed actions only, emergency recovery through the timelocked recovery key, no owner, no
admin) must never depend on a fee table, a sink or a token behaving. So:

- `VAULT_WITHDRAW`: the Omega app adds a second device-signed `TRANSFER` action (fee in the same asset → payments
  sink) to the same review; the device signs both and the app submits the fee action right after the withdrawal.
  The fee is inside what the user's device key signs (exact amount and recipient in the action digest).
- `VAULT_CREATE` (0): bps of the initial funding, as a separate transfer in the creation flow, if ever turned on.
- Recovery (`initiateRecovery` / `finalizeRecovery`), device management and any action submitted outside the Omega
  app never carry an Omega fee and never read the fee table. The vault's existing `maxFee` / `feeRecipient` slot
  stays reserved for paying a submitter's network cost.

### 8.7 What could not be done safely, and limits

- Fees cannot be forced on the third parties: every wrapper and client-layer fee can be bypassed by using Across,
  the official bridge, the announcer, HoodLock or the vault directly.
- Official-bridge ERC-20 deposits of WETH-gateway or custom-gateway tokens are not wrapped (§8.3): direct deposit +
  separate fee transfer.
- HoodLock and vault fees are client-layer, not enforced on chain.
- Ethereum-side fees need someone to flush the forwarder; token flushes depend on the retryable being redeemed.
- Fork tests replace the ArbSys precompile with a local stand-in (anvil has none); the real precompile was probed
  read-only (`arbChainID() = 4663`) by the deploy script.
- Status (2026-12-18): the 4663 wrappers are deployed with the core (Across, official-bridge withdrawal, transfer
  router); the Relay fee wrapper is live since 2026-12-18; the Ethereum-side contracts are planned (Launching soon).

Code: `contracts/src/fees/*`; tests `contracts/test/fees/*` (unit, fuzz, invariant), `contracts/test/fork/
FeeWrappersFork.t.sol`, `EthereumFeesDryRun.t.sol`, `MainnetDeployDryRun.t.sol`
(`test_dryrun_feeWrappers_feesReachFeeCollector`); deploy `script/deploy/OmegaDeployBase.sol` (`fees.wrappers`),
`DeployOmegaEthereumFees.s.sol`, `VerifyOmegaEthereumFees.s.sol`, `deploy/ethereum.config.template.json`.
