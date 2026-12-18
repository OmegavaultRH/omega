# ADR-003 — Omega DEX: integrate Uniswap on 4663 first, protected liquidity via vaults, shielded execution as research

- Status: **Accepted** for phases 1–2 (2026-12-14 proposal; deployed 2026-12-15/16). The text below is the
  2026-12-14 decision record, with status notes where things have since shipped.
- Owner: DEX + cross-chain track
- Feature state (2026-12-18): `Live` — Omega DEX / public swaps (`OmegaSwapFeeAdapter`, pool registry and
  `OmegaUniversalSwapAdapter` deployed on 4663 on 2026-12-15, `OmegaSwapRouter` live since 2026-12-16), protected
  liquidity through vaults, and shielded swaps from privacy-pool notes (since 2026-12-18). The v4 hook
  (`OmegaProtectedLPHook`) is not deployed. Shielded execution inside a pool (option c) stays research.
- Related: `docs/protected-liquidity.md`, `docs/dex-ui-spec.md`, `docs/adr/ADR-004-cross-chain.md`,
  `docs/adr/ADR-002-privacy-pools.md`, `docs/chain-support-matrix.md`, `contracts/README.md#economics`,
  `contracts/src/dex/`, `contracts/test/dex/`. Source requirements: product requirements §02, §12 (pool creation and
  creator fees), §13.

## 1. Context

product requirements §13.5 asks for a "dedicated privacy-focused DEX" as a first-class product, decided after researching
what is actually feasible. §13.1 says to start with vetted integrations rather than a homegrown financial protocol.
§13.2 forbids calling a public DEX swap private because the funds came from a privacy pool. §02 requires Omega's
service fees to reach the FeeCollector with unique receipts, and it excludes LP principal, provider fees and
creator fees from Omega earnings.

**Privacy statement (binding for every Omega surface).** A swap executed on a public AMM (Uniswap v3/v4 or any pool
on Robinhood Chain) is public. Token in, token out, amounts, pool, sender contract, recipient, block and time are all
visible on chain. That stays true when the input came out of a privacy pool. A withdrawal followed by a swap can be
linked through amount, timing, recipient and gas payer. Omega never labels such a swap private or shielded.
(Shielded swaps, live since 2026-12-18 and described in `docs/privacy/shielded-actions.md`, are a different thing:
a privacy-pool note is spent straight into the swap, so no account of the user appears in it; the swap itself, its
tokens, amounts and timing stay public.) Only option (c), which does not exist yet, could provide execution privacy,
and only for the fields its reviewed protocol actually hides.

## 2. What exists on Robinhood Chain (4663)

Addresses come from `docs/chain-support-matrix.md` (D = official docs, C = bytecode or call verified by us).
Re-checked read-only on 2026-12-14 at block ≈ 137,489,875:

| Item | Evidence |
| --- | --- |
| Uniswap v3 Factory `0x1f7d…2efa`, SwapRouter02 `0xcaf6…5cb2`, QuoterV2 `0x33e8…a9e7`, NonfungiblePositionManager `0x7399…d3e0` | D + C. `SwapRouter02.factory()` returns the v3 factory. |
| WETH/USDG v3 pools at fee tiers 100 / 500 / 3000 / 10000 | C: `getPool` returns `0x52e6…71Ca`, `0x69Bf…8d9a`, `0xa918…0334`, `0x5f00…680D`, all with code and non-zero in-range `liquidity()`. **We draw no TVL, volume or depth conclusion from this.** |
| Uniswap v4 PoolManager `0x8366…0951`, PositionManager `0x58da…a7`, Quoter, StateView | D + C. PoolManager `owner()` = `0x2BAD8182…46CD`, `protocolFeeController()` = `0x6d00…314c`. Who controls these addresses was not verified. |
| Universal Router, Permit2 | D + C. Not used by Omega (§5.3). |
| Sequencer / ordering policy | Arbitrum Orbit with a single sequencer. Ordering policy (FCFS, Timeboost, private mempool) is **not verified** for 4663. |
| Privacy | 0xbow Privacy Pools v2 bytecode is present, but 4663 is not listed in 0xbow's official docs. No shielded DEX, batch auction or intent settlement protocol is known on 4663. |

Licences (as understood, **not re-verified this session**): Uniswap v3-core was BUSL-1.1 and is now GPL-2.0-or-later
after its change date. v3-periphery is GPL-2.0-or-later. v4-core core contracts are BUSL-1.1, and some interface and
library files carry MIT SPDX headers. **Omega copied no Uniswap source.** The PoC's interfaces were written from the
public ABI, and their selectors were checked with `cast sig`. Calling deployed contracts needs no licence. Deploying
a fork of BUSL code would; Omega vendors no Uniswap source.

## 3. Options

**(a) Integration / aggregator.** Omega routes users' swaps to the deployed Uniswap v3 (and later v4) pools through a
small Omega contract, the `OmegaSwapFeeAdapter`. The adapter takes an explicitly quoted service fee in the input
token and records it as a FeeCollector receipt. Omega deploys no AMM.

**(b) Reviewed AMM: Uniswap v4 hooks on the deployed PoolManager.** Omega deploys hook contracts (not a new AMM) that
attach custom policy to pools created on the existing PoolManager. Evaluated hook: `OmegaProtectedLPHook`. In pools
created with it, liquidity can be modified only through Omega's router, and only by the Omega PQ vault that owns
the position. That gives "protected LP" at the pool level. A hook could also charge fees (`afterSwap` return
delta), which we evaluated and rejected for now (§4).

**(c) Shielded execution.** Swaps whose inputs and outputs stay inside a shielded pool, settled through a batch
auction or intent solver (Penumbra ZSwap-style, Renegade-style MPC dark pool, or Railgun "relay adapt" style: a pool
withdraw, a public swap and a re-deposit in one transaction).

### 3.1 Comparison

| | (a) Integration + fee adapter | (b) v4 hook on deployed PoolManager | (c) Shielded execution |
| --- | --- | --- | --- |
| UX | Standard swap: quote, sign once, done. Works from EOA, relayer (EIP-712) or PQ vault (`execute`). | Same swap UX. LP UX goes through the vault (each add/remove needs a device signature). | Multi-step: shield, wait for the batch or solver, unshield. Latency of minutes. Note management. |
| Cost (gas on 4663, ~0.02 gwei) | `swap` median ≈ 448k gas, max ≈ 470k in the local gas report. That includes the mock router and a new FeeCollector receipt (cold storage); a real v3 pool swap costs a different amount. | Hook checks add a few thousand gas per modify. Pool creation is permissionless. | PLONK verify ≈ 265k (Groth16 ≈ 220k until 2026-12-16) plus a deposit of ~926k and a withdraw of ~1.1M (measured in ADR-002). A batch circuit does not exist. |
| Liquidity | Uses existing Uniswap liquidity on 4663 from day one. | Hook pools start empty and fragment liquidity away from the existing pools. | Needs its own liquidity inside the shielded set. That is a cold-start problem twice over. |
| MEV | Public swap. Sandwich risk depends on sequencer ordering (unverified). Mitigations: exact `minAmountOut`, short deadline, quote freshness. | Same as (a) for swaps. LP removal is vault-gated, which does not affect JIT or sandwich attacks. | A batch with a uniform clearing price removes intra-batch sandwiching. Solvers and the batch operator become new trust points. |
| Proof constraints | None | None | Needs new circuits (batch clearing and note-in/note-out swap) and a trusted setup, or a transparent system. **We must not invent these** (§12). No reviewed construction targets 4663. A PQ variant is further out still (`docs/quantum-privacy-pools.md` §4). |
| Security surface | Small: one immutable adapter that calls one function on one allowlisted router, plus the real economics contracts. | Hook bugs can brick or drain pools. Hook address bits are permanent. The PoolManager is owned by a third-party admin. | Largest: circuits, setup, solver or MPC, relayer, pool contracts. |
| Regulatory exposure | Omega charges a fee for routing swaps on a third-party protocol. Interface/aggregator questions per jurisdiction. | Plus: Omega deploys pool infrastructure and restricts who can LP. | Highest: privacy-enhancing trading, sanctions screening, association sets. |
| Privacy | None (public) | None (public). Protection ≠ privacy. | Partial, and only what the reviewed protocol hides. Deposits and withdrawals remain public. |
| Time to testnet | Weeks (PoC exists) | Months: needs a v4-core compile, real PoolManager tests and review | Research: multi-quarter, review-bound |

## 4. Decision

1. **Phase 1: integrate (option a).** Public swaps on the existing Uniswap v3 pools via SwapRouter02
   `exactInputSingle`, wrapped by `OmegaSwapFeeAdapter`. Omega's only own on-chain code in the swap path is the
   adapter. Multi-hop (`exactInput`) and v4 routes are added later as separate adapters with their own tests.
2. **Phase 2: protected liquidity without new pool code.** Uniswap v3 / v4 position NFTs are held by the user's
   `OmegaVault`. Every withdrawal or fee collection needs an ML-DSA device signature: for Uniswap v3 through the
   dedicated vault action LP_WITHDRAW (type 10, §9), not through `EXECUTE`. This needs no hook. Definition and
   accounting: `docs/protected-liquidity.md`.
3. **Phase 3: the v4 hook (option b), only if Phase 2 shows a real need for pool-level enforcement.** That means
   pools where *every* position is vault-protected. Before any testnet use it must be recompiled against v4-core,
   tested against the deployed PoolManager and independently reviewed. **The hook takes no fee.** Omega's service
   fees stay in adapters, where they are quoted, disclosed and receipted. A hook fee would be charged to
   swappers who never saw an Omega quote, and it would mix Omega earnings with pool economics.
4. **Phase 4: shielded execution (option c) stays research.** We take it up once a reviewed construction exists
   for EVM or Arbitrum. Until then the
   UI shows "Private swap: not available" with an opt-in public alternative (§13.2).
5. **Rejected:** forking or writing an AMM curve, a Uniswap fork, a hook-based Omega fee, Universal Router
   calldata passthrough, and "private swap" labels on public swaps.

## 5. Components

### 5.1 Factory and pools
- Phases 1–2: **no Omega factory.** Pools are Uniswap's (v3 Factory, v4 PoolManager singleton). Omega never
  custodies pool reserves.
- Phase 3: pools are created permissionlessly on the PoolManager with `hooks = OmegaProtectedLPHook`. The
  PoolManager is the factory. The hook validates `beforeInitialize` (own address in the key, no native currency, no dynamic-fee key:
  red-team RT-DEX-07).

### 5.2 Router and fee adapter (`contracts/src/dex/OmegaSwapFeeAdapter.sol`)

> **Legacy (2026-12-14).** Omega fees are now adjustable through the governed fee table `OmegaFeeConfig`
> (`docs/economics/fees.md`). This adapter is **not** changed: it stays immutable with its fixed `FEE_BPS` (30 bps =
> the approved `SWAP_STANDARD` starting value) and is marked legacy. It is still used under the shielded swap (which
> adds a governed surcharge up to `SWAP_SHIELDED`) and the batch swap. Swap paths whose fee can change read
> `SWAP_STANDARD` / `SWAP_STABLE` from `OmegaFeeConfig` through `IOmegaFeeConfig.feeBps`.

- **Quote binding.** The EIP-712 `SwapQuote` covers user, router, tokenIn, tokenOut, poolFee, gross amountIn, feeBps
  (must equal the immutable `FEE_BPS`), exact feeAmount (`floor(amountIn·FEE_BPS/10000)`), minAmountOut, recipient,
  nonce and deadline. The user submits it directly, or a relayer submits it with the user's signature (65-byte
  ECDSA, low-s). Smart accounts, including the PQ vault, call directly.
- **Fee.** In the input token, taken from the gross input. It is capped by the immutable `FEE_BPS`, which is itself
  capped at 100 bps (1%) in code. The deployed adapter uses 30 bps, the approved `SWAP_STANDARD` starting value. Fees below one base unit
  round to 0, and then no receipt is created. Every swap, including a zero-fee one, still requires the
  FeeCollector intake to be open and this adapter to be the product's active adapter (red-team RT-DEX-01).
- **Receipt id** = `keccak256("OMEGA_DEX_SWAP_RECEIPT_V0", chainid, user, nonce, quoteHash)`. It goes to
  `FeeCollector.collect(PRODUCT_ID, receiptId, tokenIn, fee)`. The nonce is consumed only on success. A retry after
  success reverts `NonceAlreadyUsed`, and a failed attempt rolls back entirely, so a fee is never collected twice.
  If the FeeCollector ever reports `created = false`, the adapter reverts.
- **Safety checks.** The adapter enforces the deadline and `minAmountOut`, measured as the recipient's balance
  increase, which must also equal the router's reported output. It refuses the zero address, the SwapRouter02
  sentinels `address(1)` and `address(2)`, the adapter, router, collector and token addresses as recipients. It
  builds the only call it makes itself (no arbitrary calldata). Approvals are exact and reset to 0. The input pull
  must equal the quoted amount (fee-on-transfer protection at runtime), the router must consume exactly the net
  input, and the adapter's input balance must be unchanged at the end.
- **Token policy** comes from the economics `AssetRegistry`. Input must be `isFeeAsset` and of class
  `StandardERC20`. Output must be a listed `StandardERC20`. Fee-on-transfer and rebasing classes cannot be
  listed. Native ETH is unsupported in the PoC (use WETH).
- **Router allowlist.** Adding a router: `ROUTER_MANAGER_ROLE` proposes it, and anyone can enable it after the
  immutable delay of at least 2 days. Removal by the manager or `ROUTER_GUARDIAN_ROLE` is immediate. Production
  allowlist: SwapRouter02 `0xcaf6…5cb2` only.
- **Not supported:** native ETH, exact-output, multi-hop, price-limit partial fills, Permit2 and Universal Router.
  Universal Router is excluded because its command-encoded calldata cannot be reviewed field by field the way a
  typed `exactInputSingle` call can.

### 5.3 Quoting
- Off chain: `QuoterV2.quoteExactInputSingle` via `eth_call` on the net amount (`amountIn − fee`). The SDK then
  builds the §13.1 quote object: chain, tokens, amountIn, fee (bps and amount), provider fee tier, expected out,
  `minAmountOut = expected·(1 − slippage)`, price impact against the pool's mid price, expiry (≤ 2 min suggested),
  route steps (`[v3 pool]`), privacy mode `public`, limitations, contract target (adapter) and expected action.
- On chain the adapter enforces only what it can: the fee formula, minOut, deadline, recipient and token policy.
  "Best price" is never promised.
- The SDK calldata and EIP-712 builder (`packages/sdk/src/omegaSwap.ts`: `buildOmegaSwapTx`,
  `buildOmegaSwapTypedData`, `validateOmegaSwapQuote`) refuses `minAmountOut = 0` and any deadline that has passed
  or is more than 30 minutes away, so such a quote never reaches a wallet for signing (RT-DEX-06). Since
  2026-12-14 the adapter also refuses them on chain (`NoSlippageProtection`; `DeadlineTooFar` beyond
  `MAX_QUOTE_LIFETIME` = 1 hour), checked after the signature. The 2-minute expiry above remains the UI default.

### 5.4 Registry (`contracts/src/dex/PoolRegistry.sol`)
- Permissionless discovery listing of **existing** v3 pools (checked against the immutable v3 factory) and
  initialized v4 pools (checked via StateView). Both tokens must be listed as `StandardERC20` in the AssetRegistry.
  If a token is later delisted, the pool becomes inactive automatically.
- **Spam controls:** the token-policy gate, an existence check, one listing per pool, a per-creator cooldown, an
  unverified default, and a guardian `hide` with a reason hash. A hidden listing can then be superseded (below).
  No record is ever erased.
- **No listing bond.** A forfeited bond would need a destination. If it went to Omega it would be a new, ambiguous
  revenue category under §02; if it were refunded it would require custody. Discovery spam costs the UI, not the
  chain, and the UI shows unverified pools separately. We revisit this if spam is observed.
- **Verified flag.** Only `VERIFIER_ROLE` can propose verification, with an evidence hash. It takes effect after an
  immutable delay of at least 2 days, during which a guardian or verifier can cancel. Revocation is immediate. The
  admin cannot verify without holding the role. `verified` alone does not mean usable: a token can be delisted
  while a verification is pending (RT-DEX-05). Clients show "Verified" only from the view
  `isVerifiedAndActive(id)`, which returns `verified && isActive(id)` (listed, not hidden, both tokens still
  `StandardERC20` in the AssetRegistry).
- **Creator terms.** A terms document hash plus `creatorFeeBps`, which defaults to 0. Its cap
  `MAX_CREATOR_FEE_BPS` is immutable, 0 until a creator-fee policy is approved, and limited to 20% in code. The
  registry holds no funds, has no receive/fallback and no reference to the FeeCollector. A creator share, if ever
  approved, comes from that pool's LP fee accrual. It is **never Omega earnings and never carved from 40/50/10**.
- **Creator fee needs an attested creator; squatted listings can be superseded** (amended rule, see below).
  - The terms a lister writes are a claim. The registry records them as written but honours none of the fee:
    `effectiveCreatorFee(id)` returns `(0, address(0))` until `VERIFIER_ROLE` has attested that the listing's
    `creator` is the pool's creator. Attestation follows the same pattern as verification:
    `proposeCreatorAttestation(id, attestationHash)` (verifier only, evidence hash), the same immutable delay
    (at least 2 days) during which a verifier or guardian can cancel, `finalizeCreatorAttestation` by anyone after
    the delay, and immediate `revokeCreatorAttestation`. `hide` clears it, and `unhide` does not restore it.
    The attestation belongs to one listing record, not to the pool key. Any future creator-fee consumer must read
    `effectiveCreatorFee`, never `getListing(id).creatorFeeBps`.
  - `supersede(id, reasonHash)` (`LISTING_GUARDIAN_ROLE` only) works only on a **hidden** listing. It copies the
    whole record into an archive under `archivedListingId(id, version)`, readable with `getArchivedListing` and
    `archivedListingsOf(id)` (oldest first), and frees the pool key so the pool can be listed again. It emits
    `ListingArchived` and `ListingSuperseded`. It touches no funds: the registry holds none, and an invariant
    campaign checks that every balance is unchanged across each supersede. A re-listed key starts unverified and
    unattested. The listing index (`listingCount`/`listingAt`) lists each pool key once.
  - Residual risk: after a supersede, the first caller can list the pool again, so a squatter can re-list (after
    its cooldown, or from another address). Without an attestation that earns nothing, and the guardian can hide
    and supersede again. If that becomes a pattern, a reservation for the attested creator is the next step.
  - **Amendment (2026-12-14, founder decision on red-team RT-DEX-03).** The original rule was "listings are hidden,
    never deleted" and "terms are fixed at listing, and the lister's creator fee applies". Red-team RT-DEX-03
    showed that the first lister of an existing pool, who need not be its creator, owned the attribution and fee
    recipient forever, and that hiding the listing blocked the pool from ever being listed again. The rule is now:
    terms are fixed for the life of one listing record; the creator fee is honoured only after a timelocked
    verifier attestation; a hidden record can be superseded into the archive, and nothing is erased.
    `MAX_CREATOR_FEE_BPS` is still 0, so no value was at stake before or after this change.

### 5.5 Fee adapters
One adapter per product id: `omega.product.dex.swap.v3` (Phase 1). Later adapters (v4 single-pool, multi-hop, LP
service fee) each get their own `productId`, so revenue can be attributed per product without user data. The
FeeCollector receipt stores no user address. The adapter's `SwapExecuted` event does carry the swap's public data,
which is already public through the swap itself.

### 5.6 Indexer
Index `SwapExecuted`, `FeeReceived` (filtered by `productId`), the registry events (`PoolListed`,
`Verification*`, `Listing*` including `ListingArchived` / `ListingSuperseded`, `CreatorAttest*`, `CreatorAttested`)
and `ProtectedLiquidityModified`. After `ListingSuperseded`, the indexer keys the old record by its archive id and
starts a new record for the pool key. Rules:
- page `eth_getLogs` at ≤ 30,000 blocks per address (public RPC limit);
- show `pending` until the `finalized` block tag passes the log's block, and handle reorgs by `(blockHash, logIndex)`;
- compute pool analytics only from observed events and state reads, never from estimates;
- do not join DEX swaps to privacy-pool activity.

### 5.7 Governance and upgrades
| Contract | Upgradeable | Admin surface | Can move user funds? |
| --- | --- | --- | --- |
| OmegaSwapFeeAdapter | No (no proxy, delegatecall or selfdestruct) | `ROUTER_MANAGER_ROLE` (timelocked add), `ROUTER_GUARDIAN_ROLE` (remove, cancel). FEE_BPS, product id, collector and delay are immutable. | No. It moves only what the signed quote specifies, within one call. |
| PoolRegistry | No | `VERIFIER_ROLE` (timelocked verification and creator attestation), `LISTING_GUARDIAN_ROLE` (hide/unhide, supersede a hidden listing, cancel, revoke) | Holds nothing |
| OmegaProtectedLPHook | No | **None** | No |
| OmegaProtectedLiquidityRouter | No | **None** | Only for the calling vault's own position, paid to that vault |

A fee change means deploying a new adapter, registering it as a new product with the FeeCollector, and moving the
UI to it. The old adapter keeps working until its product is deactivated. Roles go to the admin account
(`roles.admin`). Today that is the founder's own wallet; a multisig with documented signers is recommended
but not set up.

### 5.8 Protocol risk register
| Risk | Mitigation | Residual |
| --- | --- | --- |
| Malicious or compromised router | Allowlist with timelock; exact approval; balance-delta checks; reentrancy guard. Tests cover under-delivery, false reporting, partial pulls, over-pulls, reentry and self-delivery. | A router delivering exactly `minAmountOut` while the price is worse is indistinguishable from slippage. Keep slippage tight. |
| Sandwich / MEV | Tight `minAmountOut`, short deadlines, fresh quotes | Ordering policy unverified (§2). |
| Token risk (fee-on-transfer, rebasing, pausable, blacklist) | Registry class gate plus runtime deltas | Pausable or blacklisting tokens (e.g. USDG may be a proxy) can freeze a swap. That is shown as a risk flag. |
| Uniswap / PoolManager bugs or admin actions | Third-party risk. Disclosed. | Not mitigable by Omega. |
| v4 hook bugs | Phase 3 gating (review, v4-core build) | — |
| Fee mis-accounting | Real FeeCollector; one receipt per swap; deterministic id; invariant campaign | Invariant campaign over the economics contracts. |

### 5.9 Integration interfaces
- **Solidity:** `OmegaSwapFeeAdapter.swap(SwapQuote, bytes sig) → (amountOut, receiptId)`; `quoteHash(SwapQuote)`;
  `quoteFee(amountIn)`; `computeReceiptId(user, nonce, quoteHash)`; `cancelNonce(nonce)`.
  `PoolRegistry.listV3Pool / listV4Pool / getListing / isActive`.
  `OmegaProtectedLiquidityRouter.addLiquidity / removeLiquidity` (called by a vault).
- **SDK (requested from the core packages):** a `DexQuote` zod schema
  that mirrors `SwapQuote` plus display fields; an EIP-712 typed-data builder for `SwapQuote` (domain name
  `OmegaSwapFeeAdapter`, version `0`); `describeSwap(quote)` for the review screen; bigint end to end.
- **Vault:** swaps from a PQ vault use `EXECUTE` on `adapter.swap` (allowlist target + selector) after an exact
  `APPROVE` of `amountIn` to the adapter.

## 6. Local PoC evidence (2026-12-14)

`cd contracts && forge test --match-path 'test/dex/*'` gives **67 tests passing** in 4 suites, against the REAL
economics contracts (AssetRegistry, FeeCollector, RevenueRouter and buckets, deployed in the fixture) and the REAL
OmegaVault + OmegaVaultFactory (with the vault track's test-only mock PQ verifier):
- `OmegaSwapFeeAdapter.t.sol`: 36 tests, including a 512-run fuzz of fee conservation;
- `OmegaSwapFeeAdapterInvariant.t.sol`: 4 invariants, 128 runs × 64 calls, plus a non-vacuity check;
- `PoolRegistry.t.sol`: 17 tests;
- `OmegaProtectedLPHook.t.sol`: 13 tests.

Mocks used: `MockV3Router` (SwapRouter02 `exactInputSingle` semantics: pull via transferFrom, recipient sentinels,
"Too little received", x·y=k with v3 fee units), `MaliciousV3Router` (6 misbehaviours) and `MockPoolManager`
(hook bits, callbacks, flash accounting only; no ticks, prices or fees). **None of this demonstrates behaviour
against the real Uniswap contracts.**

## 7. Hook feasibility note

v4-core is not installed (`ls contracts/lib` lists only `forge-std`) and we did not copy it. The hook PoC is built
on Omega-written, ABI-compatible minimal types (`src/dex/v4/V4MinimalTypes.sol`). The hook selectors equal v4
`IHooks`; the test `test_hookSelectorsMatchV4IHooks` checks them. The permission-bit layout is recalled from
public v4 documentation and is marked for re-verification. `modifyLiquidity` in the mock returns two plain `int256`s
instead of v4's packed `BalanceDelta`. The router refuses any fee-accrual delta on add, because the mock does not
model fees. **Conclusion:** the policy design is feasible and tested at the interface level. A real implementation
needs v4-core (licence review), real `BalanceDelta` handling and accrued-fee handling.

## 9. Protected liquidity (Phase 2), implemented locally 2026-12-14

**What it is.** A Uniswap v3 position NFT (NonfungiblePositionManager `0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3`
on 4663, verified read-only: `factory()` and `WETH9()` match the registered v3 factory and WETH) is moved into the
user's `OmegaVault` with a normal `safeTransferFrom`. From then on the only ways to remove liquidity, collect fees,
burn the NFT or move it are vault actions signed by an active ML-DSA-65 device key:

- `withdrawLiquidity(action, auth, terms)`, action type **LP_WITHDRAW = 10**: `asset` = position manager,
  `amount` = tokenId, `recipient` = where collected tokens go (the vault itself, or an explicit signed address),
  `dataHash` = `lpTermsHash(liquidity, amount0Min, amount1Min, deadline, amount0Max, amount1Max, burn)`. The vault
  calls `decreaseLiquidity` → `collect` → `burn` in that order with exactly those values, atomically.
- `transferNft` (type 9) to move the position out.

It reuses the existing `OmegaVaultAction` struct and typehash, so nonce, expiry, device key, fee cap and the
EIP-712 chain/vault domain bind it exactly like every other action. Specification: `docs/key-lifecycle.md` §6.1.

**Decisions.**
1. *A dedicated action type instead of EXECUTE.* EXECUTE only signs a calldata hash; a review screen cannot show the
   collect recipient or slippage floors from a hash, and v3 `collect` with recipient 0 leaves the tokens in the NPM,
   where anyone can take them with `sweepToken` (shown on the fork). LP_WITHDRAW decodes and binds every term, and
   the vault refuses recipient 0 and recipient = position manager. `decreaseLiquidity`, `collect` and `burn(uint256)`
   are now on the EXECUTE denylist, so the opaque path is closed.
2. *Terms in `dataHash`, not new struct fields.* The action typehash, every earlier vector and the Stylus/Solidity
   verifier input (a 32-byte digest) stay unchanged; the terms are an EIP-712 sub-struct hash.
3. *No position-manager allowlist in the vault.* The NPM address is signed; the vault gives the named contract no
   value and no approval, so a wrong contract can only waste the nonce and at most `maxFee`. The client shows the
   verified 4663 NPM from `packages/chain`.
4. *Deadline ≤ expiry* and canonical terms (no minimums or deadline without a decrease; something must happen), so
   the review screen never shows a term that has no effect.
5. *v3 only.* v4 positions keep the EXECUTE `modifyLiquidities` path (opaque; VR-10) until a v4 decoder exists.

**Not claimed.** This is protection of *control*, not of value: no protection from impermanent loss, price moves,
MEV, pool or token failure. The position, its owner (the vault) and every withdrawal are public.

**Evidence (local only).** `test/vault/OmegaVaultLP.t.sol` (12), `CrossLanguageLpVectorsTest` (shared TS ↔ Solidity
vectors, real ML-DSA-65), `test/fork/ProtectedLiquidityFork.t.sol` (5, anvil fork of 4663 with the real NPM, the
real WETH/USDG 0.05 % pool and real ML-DSA-65 signatures: a real position is minted, moved into a vault, and
decrease/collect work only with a valid signature; every tampered action field, every tampered term, a bit-flipped
signature and the recovery key are refused; real swap fees are collected to an explicit recipient; full exit and
burn). LP_WITHDRAW decrease + collect costs about 7.63M gas, almost all of it the ML-DSA verify. Web: Vaults page, "Protected liquidity" builds the request
and prints the exact terms and digest (as of 2026-12-14; vaults are deployed and live since 2026-12-15).

## 10. Universal swap: any token (OmegaUniversalSwapAdapter), implemented locally 2026-12-14

**Goal.** Swap ANY token on 4663, including tokens launched minutes ago, and still send the Omega fee to the
FeeCollector (40/50/10). The legacy `OmegaSwapFeeAdapter` (one v3 pool, fee from the input only, immutable 30 bps)
stays deployed and untouched; the new contract sits next to it with its own FeeCollector product.

**Contract** `contracts/src/dex/OmegaUniversalSwapAdapter.sol` (23,382 B runtime, 1,194 B below the 24,576 B limit):

1. *Exact input, 1 or 2 legs.* Leg kinds: `0` Uniswap v3 `SwapRouter02.exactInput` (1–4 pools, packed path);
   `1` Uniswap v4 PoolManager (1–4 pools in one `unlock`, native ETH bridged to WETH at the leg boundary);
   `2` an allowlisted `IOmegaSwapVenue` (extension point, used by the Pons v2 curve venue below);
   `4` Uniswap v2 through an allowlisted v2 **factory** (pairs resolved with `getPair`, never caller-supplied; the
   input of each pair is measured, so fee-on-transfer inputs work on v2). Kind `3` is not a leg: it allowlists a v4
   hook.
2. *Fee always in a fee asset* (`AssetRegistry` fee asset + StandardERC20, today WETH and USDG): from the input if it
   is one, else from the output, else the route must have two legs that meet in a fee asset and the fee is taken
   from the middle amount. The fee token in the signed quote must equal the one the contract derives.
3. *Governed, adjustable rate.* `currentFeeBps` reads `OmegaFeeConfig.feeBps(SWAP_STANDARD | SWAP_STABLE)` (30 / 10
   bps approved; stable = both ends in the adapter's stable set, set at construction from `fees.stableTokens`). The
   quote binds the exact rate; a changed rate reverts the swap. The adapter keeps its own 100 bps ceiling.
4. *Balance-delta accounting.* Input received, every leg's consumption (must equal the leg input exactly) and output,
   and the recipient's final receipt (`minAmountOut` is checked there, so output taxes are covered) are measured.
   After the swap the adapter holds no token, no ETH and no allowance (checked at the end of every swap).
5. *Pool policy.* v4 pools must be hookless or use an allowlisted hook (Pons v2 `0xE5e7…e044`, Pons v3
   `0xB496…65Cc` in the deploy config). A static LP fee above 10% is refused (`V4FeeTooHigh`: trap pools with
   75–88% fees appear ~200 times a day on 4663); a dynamic fee is accepted only together with an allowlisted hook.
6. *Venue allowlist.* Every router, PoolManager, v2 factory, hook and venue is proposed by `VENUE_MANAGER_ROLE`, waits
   `VENUE_DELAY` (≥ 2 days), and is then enabled by anyone. The manager or guardian removes one immediately.
7. Same EIP-712 quote pattern as the legacy adapter (unordered nonces, ≤ 1 h deadline, `minAmountOut > 0`,
   recipient may not be a route contract, signature or `msg.sender == user`), with a nested `Leg[]` struct.
   TS ↔ Solidity hash vector: `test_quoteHash_matchesTypeScriptVector` ↔ `packages/chain/src/universalSwap.test.ts`.

**Pons v2 bonding curve** (`contracts/src/dex/venues/OmegaPonsV2Venue.sol`, kind 2). Pons v2 tokens trade on a
per-token curve before they graduate. The venue only accepts the curve the configured Pons v2 factory reports for the
token (`getLaunchedToken`), in phase 0 and not ready to graduate; it refuses buys while a snipe tax is active, refuses
partial fills (Pons would refund the rest), and leaves nothing behind. Pons has no integrator fee; the Omega fee is
taken by the adapter in WETH (or the pair token) as a separate FeeCollector transfer, like every other route. Pons v1
and v3 tokens and graduated v2 tokens are ordinary v3/v4 pools and need no venue. Older Pons v2 stacks are not
supported (the risk check says so).

**Off-chain** (`packages/chain`): token metadata with sanity checks (`anyToken.ts`; identity is always the address),
pool discovery and best-route quoting across v2, v3, v4 (hookless and approved hooks, via the v4 Quoter so hook fees
are included) and the Pons curve (`tokenRouting.ts`, `launchpads.ts`), calldata and EIP-712 (`universalSwap.ts`).
`packages/security`: decoding and an independent check of the adapter call (`universalSwapVerify.ts`) and a token
risk check (`tokenRisk.ts`): metadata, proxy and owner switches, pool age and depth, trap and unknown-hook pools, Pons
state, and a simulated buy + transfer + sell through `eth_call` state override (never-deployed
`OmegaTokenRiskProbe`). Tiers: block / high (explicit acknowledgement) / caution / info.

**Not claimed.** A clean risk result is not a guarantee: the owner of a token, of an allowlisted hook or of the Pons
contracts can change behaviour later, and a simulation shows one block. Direct SwapRouter02 execution (offered by the
web app before the adapter was deployed) paid no Omega fee (RT-DEX-09); swaps now go through the Omega swap contract.

**Evidence (local only).** `test/dex/OmegaUniversalSwapAdapter.t.sol`, `OmegaUniversalSwapAdapterInvariant.t.sol`,
`OmegaPonsV2Venue.t.sol`, `OmegaTokenRiskProbe.t.sol`; fork: `test/fork/UniversalSwapFork.t.sol` and
`UniversalSwapForkLaunchpads.t.sol` (real SwapRouter02, QuoterV2, PoolManager, v4 Quoter, Uniswap v2, Pons v3 hook
pool, a live Pons v2 curve). Deploy: `dex.universal` in
`deploy/mainnet.config.template.json`; the same gates G-1 and G-4 apply, plus a review of the Pons venue.

## 8. Gates

| Gate | Content | Owner |
| --- | --- | --- |
| G-1 | This ADR and the fee level approved; fee methodology document published (its hash becomes the FeeCollector product `metadataHash`) | Founder |
| G-4 | Testnet (46630) deployment and end-to-end runs against the real SwapRouter02 / Quoter, if present on testnet; otherwise a 4663 fork test (read-only) | Founder approval |
| G-5 | Phase 3 only: hook rebuilt on v4-core, tested on a 4663 fork against the deployed PoolManager, reviewed | Track + reviewer |
| G-6 | Phase 4 only: a reviewed shielded-execution construction | Founder |

Never: deploy or broadcast from this track without G-1 and G-4.
