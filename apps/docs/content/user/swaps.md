---
title: Swaps
section: user
order: 11
summary: How swaps work in OMEGA, what you review before signing, and what is public.
status: Live
---

# Swaps

> Status: Live. Swaps run through the Omega swap contract on Robinhood Chain, for any token: Uniswap v2, v3 and v4,
> and the Pons launchpad pools and curve. Quotes are read live; the swap is built for your own wallet to sign. Omega
> sends nothing itself. Shielded swaps (paid from a privacy-pool note) are live.

## What a swap is in OMEGA

OMEGA does not run its own pools. A swap goes through the Omega swap contract into pools that already exist on
Robinhood Chain (Uniswap and Pons). OMEGA builds the transaction, explains it, and you sign it. The contract takes the
Omega swap fee: 0.30%, or 0.10% between stablecoins. See [Fees](fees.md).

Before you review a swap, a token risk check reads the token's code, owner switches, pool age and depth, and
simulates a small buy, transfer and sell. Tokens that cannot be sold, that take more than 10% on transfer, or that
copy a known token's name are blocked. Other warnings need your confirmation. Pools with fees above 10% are never
used.

The review also compares each pool's price on your route with that pool's **30-minute average**. If the price just
moved against you by more than 2% (between ETH and USDG; 5% for other tokens), you see **"The price just moved
against you"**: someone may have pushed the price just before your swap. Wait a few minutes and get a new price, or
use a smaller amount; to go on anyway you must tick **Continue anyway**. This is a warning, not a guarantee. If the
average can't be read, the review says so.

### Any-token routes

OMEGA finds the best route through Uniswap v2, v3 and v4 and the Pons launchpad (its pools and its bonding curve),
up to two steps through ETH or USDG. The swap contract trades only on the venues it started with; a new venue waits
a public 2-day period.

## Token pictures

Every token is shown with its contract address. Names, symbols and pictures can be copied by anyone, so the address
is what tells two tokens apart.

- **Well-known tokens** (ETH, WETH, USDG, cbBTC, Robinhood stock tokens and others) show their real logo. The logo
  ships inside the app and was matched to the token's contract address on Robinhood Chain or Ethereum. Showing it
  does not contact any outside site.
- **Other tokens**, for example new launches on Pons, can show the picture their creator set. OMEGA never loads it
  from the creator's link. The Omega server downloads it with strict limits, redraws it as a plain small image
  (nothing hidden in it survives) and the app labels it **"from the creator · not verified"**.
- **Copies:** if a token's name, symbol or picture looks like a well-known token, OMEGA shows a **warning sign**
  instead of any picture.
- **No picture:** a token without one gets a pattern made from its address, so two tokens with the same name still
  look different.

A picture never makes a token safe. The risk check above runs either way.

## What you review before signing

- Tokens, with contract addresses and decimals
- Amount in, and **minimum received**
- Price impact and slippage limit
- Fees, listed separately:
  - **Provider fee** (the pool's fee, goes to liquidity providers)
  - **Network gas** (goes to the chain)
  - **OMEGA swap fee**: 0.30% (0.10% between stablecoins), taken in ETH or USDG. See [Fees](fees.md)
- Quote expiry
- The exact contract you will interact with

If the quote changes materially, OMEGA sends you back to review. If the quote expires, you need a new one.

## Approvals

Some tokens need an approval before a swap. OMEGA asks for an **exact-amount** approval, never unlimited by default.
The approval is its own transaction with its own review.

## Visibility

Swaps are **public**. Your address, tokens, amounts and time are on chain. A swap is not private just because the
funds came from a privacy pool. A shielded swap spends a privacy-pool note straight into the swap and puts the output
into a new note, so no public account of yours appears in it, but the tokens, amounts, route and time stay public.
Shielded swaps are live since 18 Dec 2026. There is no private order routing. See
[Privacy and visibility](privacy-visibility.md).

## Risks

- Prices move. You can receive less than the quote, down to the minimum received.
- Front-running and sandwich attacks exist on public DEXs. Tight slippage limits reduce, not remove, this risk.
- Token contracts can be malicious. OMEGA blocks or warns on risky tokens, but cannot catch everything.
- OMEGA does not promise the best price.

:::details Technical detail
Quotes: Uniswap v3 QuoterV2 `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7` and the v2/v4/Pons pools via `eth_call`.
Execution: the Omega swap contract (`OmegaSwapRouter`, `0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b`), which calls
Uniswap SwapRouter02, the v4 PoolManager, v2 pairs or the Pons curve. Lifecycle: draft → validating → quoted → review
→ authorizing → submitted → confirming → finalized. It takes the fee inside the same swap transaction, in ETH or USDG,
at the rate read from the on-chain fee table, and sends it to Omega's fee sink
(`0xb5f35AA91708c4F545b3510ADAeb8b334f443A69`), which anyone can flush into the FeeCollector. Swaps to ETH pay out
plain ETH.
:::
