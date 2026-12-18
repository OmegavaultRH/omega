# DEX UI spec — for the web app (and extension/mobile) teams

Status: written 2026-12-14 (DEX track) as the design spec; updated 2026-12-18. Omega DEX, public swaps, shielded
swaps and protected liquidity (moving an existing Uniswap v3 position into a vault) are Live on Robinhood Chain
(`packages/domain/src/maturity.ts`). Adding new liquidity through Omega is not built.
Sources of truth: `docs/adr/ADR-003-dex.md` (components and rules), `docs/protected-liquidity.md` (definitions and
value separation), `contracts/src/dex/*` (field names), product requirements §13.

## 0. Global rules

1. **Availability is always visible.** Every screen and action carries one label from the shared set, read from
   `packages/domain/src/maturity.ts`: `Live`, `Launching soon` or `Coming soon`. Today:
   - reading pool state, executing swaps through the Omega swap contract, protecting an existing v3 position →
     `Live`;
   - shielded swap (from a privacy-pool note) → `Live`; amounts, tokens and timing stay public;
   - adding new liquidity through Omega → not offered; demo data appears only in the isolated, visually labelled
     **demo mode**;
   - Omega's own cross-chain bridge → `Launching soon` (`docs/xchain.md`); canonical and partner bridges → `Live`.
2. **No privacy claims on public actions.** Every swap and LP screen shows the line "Public on Robinhood Chain:
   tokens, amounts, addresses and time are visible to anyone." Do not change it when the funds came from a privacy
   pool. If a user arrives from a privacy-pool withdrawal, show an extra notice: "Swapping right after a
   withdrawal can link the two by amount and timing."
3. **Exact amounts.** bigint base units end to end. Display with the token's `decimals`. Never use floats for
   comparisons. Show at most significant digits, and give the full value on hover or long-press.
4. **No invented numbers.** No APR/APY, TVL, volume or "best price" unless observed and sourced. Every computed
   value shows its block number and source ("from pool state at block N"). Empty data → empty state, never
   placeholders that look real. Demo mode uses an unmistakable frame and a "DEMO DATA" label.
5. **Fees are itemized and never hidden** (§4 Fee breakdown). Any Omega fee shows bps and amount before signing.
6. Design language per `design/creative-direction.md` (when published). Avoid crypto clichés: no padlock icons
   for "protected", no neon "private" badges.

## 1. Trade

**Purpose:** a public exact-input swap of a supported ERC-20 through the Omega fee adapter (Phase 1).

**Inputs:** token in, token out (only `StandardERC20` assets listed in AssetRegistry; unsupported tokens are shown
greyed out with the reason), amount in, slippage (default 0.5%, range 0.05–5%, a warning above 1%), recipient
(defaults to the connected account; changing it needs an explicit confirm step that shows the full address).

**Quote panel (from `DexQuote`, refreshes every ~15 s and shows a countdown to `deadline`):**
| Field | Source |
| --- | --- |
| You pay (gross) | `amountIn` |
| Omega service fee | `feeBps` and `feeAmount` (input token), with "goes to Omega's fee contract; split 40/50/10" and a link to the methodology |
| Swapped amount | `amountIn − feeAmount` |
| Pool | v3 fee tier (e.g. 0.05%) + pool address + PoolRegistry status (Verified / Unverified / Hidden), see "Registry status rule" in §2 |
| Expected output | QuoterV2 at block N |
| Minimum received | `minAmountOut` (bold) |
| Price impact | Against the pool mid price; warn ≥ 1%, block ≥ 15% unless "I understand" is checked |
| Network fee | Gas estimate in ETH |
| Route | `[Uniswap v3 pool]`; privacy mode `public` |
| Expires | `deadline` |

**Quote guards (SDK, red-team RT-DEX-06):** quotes are built with `buildOmegaSwapTx` / `buildOmegaSwapTypedData`
from `@omega/sdk`, which refuse `minAmountOut = 0` (`min_amount_out_zero`) and a deadline that has passed
(`deadline_passed`) or is more than 30 minutes away (`deadline_too_far`). The UI default stays at 2 minutes. On
any of these the Review step shows "This quote is unsafe to sign. Refresh the quote." and offers no sign button.

**Flow:** Review → (if needed) exact approval of `amountIn` to the adapter (never unlimited; for a vault this is
the APPROVE action) → sign or submit swap → status (`Submitted` → `Included` → `Final` once the `finalized` block
passes) → receipt.

**Receipt:** tx hash, block, actual input, fee, actual output (from `SwapExecuted`), Omega receipt id (from
`FeeReceived`), status. Link to the explorer.

**Errors (mapped from contract errors):** `QuoteExpired` → "Quote expired, refresh"; `Too little received` /
`InsufficientOutput` → "Price moved beyond your slippage. Nothing was charged."; `NonceAlreadyUsed` → "This quote
was already used or cancelled. Nothing was charged twice."; `TokenNotSupported`; `RouterNotEnabled`;
`InputTransferMismatch` → "This token takes a fee on transfer. Not supported."; `IntakeIsPaused` → "Omega fee intake
is paused; swaps through Omega are unavailable. Nothing was charged." For any revert, state that **nothing was
charged**, because swaps are atomic.

**Private alternative block:** "Shielded swap" (state `Live`), paid from a privacy-pool note; it says plainly that
the swap's tokens, amounts and timing are public. The public swap requires its own explicit tap. It is never preselected as a fallback.

## 2. Pool discovery

**List:** PoolRegistry listings plus known Uniswap pools for supported pairs. Columns: pair, venue (v3 / v4), fee
tier, hook (v4: "none" / "Omega protected-LP hook" / "custom hook — unreviewed"), Verified flag (with evidence link
and verification date), in-range liquidity (raw, from state, block N), creator, creator fee (bps, "none" while the
policy is unapproved), listed date.

**Registry status rule (RT-DEX-05).** "Verified" is shown only when the on-chain view
`PoolRegistry.isVerifiedAndActive(id)` returns true. Never derive it from `getListing(id).verified`: that flag can be
true for a pool whose token was delisted while a verification was pending. If `verified` is true but
`isVerifiedAndActive` is false and the listing is not hidden, show "Inactive: a token no longer passes Omega's token
policy" instead. "Hidden" comes from `getListing(id).hidden`. Every other listing is "Unverified". The
"verified only" filter uses the same view.

**Creator and creator fee (RT-DEX-03).** The creator and terms a lister writes are a claim. Show "Creator (claimed,
not attested)" unless `getListing(id).creatorAttested` is true. Show the creator fee only from
`effectiveCreatorFee(id)`. If it returns 0 while the listing claims a fee, show "Claimed X bps, not honoured:
creator not attested". A pending attestation shows its `creatorAttestEta` countdown.

**Superseded listings.** After `ListingSuperseded`, the pool key is free and may be listed again. The pool detail page
has a "History" panel that lists `archivedListingsOf(id)` (creator, terms hash, listed date, superseded date, reason
hash) under "Earlier listings, superseded by the listing guardian".

**Filters:** verified only (default ON), venue, token, "show hidden" (off; hidden listings show the guardian's
reason hash).

**Sections:** "Verified", "Unverified: listed by anyone, not reviewed by Omega", "Hidden" (collapsed). The
unverified section header states: "Listing is permissionless. Unverified pools may use unsafe tokens or hooks."

**List a pool:** pool address (v3) or pool key (v4) → preflight (token policy, canonical factory or StateView
check, duplicate, cooldown) → creator terms (document link, hash computed client-side) → creator fee (disabled:
"Creator fees are not enabled. Policy pending approval.") → submit. Copy: "Listing does not create, fund or custody
a pool."

## 3. Pool detail

Header: pair, venue, fee tier, addresses (pool / PoolManager + poolId), hook address and review status, verified
badge plus evidence hash, creator and terms hash. Panels:
- **State (Live, read-only):** current price, tick, in-range liquidity, block N.
- **Observed activity:** swaps and liquidity events from the indexer, paged and finality-tagged. "No observed
  activity in the indexed range" when empty.
- **Risks:** token flags (proxy, pausable, blacklist), hook risk, impermanent loss explainer, third-party protocol
  risk.
- **Actions:** Trade this pair. (Adding liquidity through Omega is not offered.)

## 4. Fee breakdown (component reused in Trade, Liquidity and History)

Rows, always in this order, each with amount and unit:
1. **Omega service fee**: bps, amount, receipt id. The only row counted as Omega earnings.
2. **Pool LP fee**: fee tier of the swapped amount, paid to liquidity providers, not Omega.
3. **Protocol fee** (v4 PoolManager protocol fee if switched on): third party, not Omega.
4. **Creator share**: only for LP views, only if a policy is approved; otherwise "none".
5. **Network fee**: gas.
6. **Relayer fee**: if a relayer submitted.

Footer: "Omega service fees go to Omega's FeeCollector. The 40% HoodLock $LOCK buy-and-burn / 50% eligible $OMEGA
lockers / 10% team and operations split is Launching soon. Other rows are not Omega earnings." No row may be merged with another.

## 5. Liquidity management

**Positions list:** each position with pair, range, in-range or out-of-range, liquidity, redeemable amounts (block
N), uncollected fees, **Protection** status (`Protected: withdrawals need your vault device signature` /
`Not protected: held by <address>`), venue and hook.

**Add liquidity:** pair and fee tier (or protected pool), range picker (ticks shown with prices), amounts, preview of
exact approvals (one per token), owner = the vault (default for protected) or the wallet. The review screen shows
the vault action fields (`describeVaultAction`) that the device will sign.

**Remove / collect:** percentage, min amounts (slippage), recipient fixed to the vault (protected) with a
separate "move to wallet" step (a vault TRANSFER, separately signed).

**Protect an existing position:** moving a Uniswap v3 position NFT into the vault. `Live`. The
original 2026-12-14 note, kept for history: the vault could not receive
`safeTransferFrom` (see protected-liquidity §2.1).

**Explainers (required, short):** what "protected" means and does not mean (copy from protected-liquidity §1),
impermanent loss, out-of-range, the recovery timelock.

## 6. Position history

A per-position timeline: created, increased, decreased, collected, transferred and protected. Each entry has tx
hash, block, finality tag, token amounts and the signing device (key hash prefix for vault actions). Export as CSV
with base units plus decimals. Collected fees are summed only from observed `collect` events.

## 7. Analytics

Allowed and sourced only: per-pool observed swap count and volume **within the indexed block range** (the range is
displayed), Omega fee receipts per asset (from FeeCollector events: totals, pending and settled), PoolRegistry
counts (listed, verified, hidden). Each chart shows its data provenance (indexer version, from/to block,
`finalized` boundary).

Forbidden: APR/APY, projected earnings, "TVL secured", USD conversions without a named price source and timestamp,
and charts filled with demo data outside demo mode.

Empty state: "No data yet." (The 2026-12-14 text said the DEX contracts were not deployed; they are live since
2026-12-15.)

## 8. Cross-chain entry point

A "Bridge" tab (`Live`: canonical bridge plus the Across and Relay partner bridges; Omega's own bridge is Launching
soon). It describes timing honestly (deposits ~10 min; official withdrawals about 6.4 days plus a claim). Statuses:
`Initiated`, `Source final`, `Redeem required`, `Claim required`, `Executed`, `Refund available`, `Refunded`,
`Unknown — do not resend`. Never "instant", never "private".

## 9. Accessibility and states checklist (every screen)

Loading (skeletons without fake numbers), empty, error with recovery action, stale (data older than N blocks →
banner), disconnected, wrong chain (4663 / 46630 only), paused (FeeCollector intake paused), demo mode frame.
Keyboard-complete flows; amounts announced with units for screen readers; never use colour alone for risk.
