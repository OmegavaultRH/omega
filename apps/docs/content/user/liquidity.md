---
title: Liquidity
section: user
order: 13
summary: What "protected liquidity" means precisely, and the losses it does not prevent.
status: Live
---

# Liquidity

> Status: Live on the website for Uniswap v3 positions on Robinhood Chain. Uniswap v4 positions are not supported yet.

## What providing liquidity means

You deposit two tokens into a DEX pool (for example a Uniswap pool on Robinhood Chain). Traders swap against the
pool and pay a fee, part of which goes to liquidity providers. You get a position that you can later withdraw.

## What "protected" means in OMEGA

A **protected liquidity position** is a liquidity position **owned by your OMEGA vault**. Withdrawing or changing
it needs your vault's post-quantum device authorization. That is the whole meaning.

**Protected does not mean:**

- protected from **impermanent loss** (you can end up with less value than if you had held the tokens),
- protected from price drops,
- protected from bugs in the DEX contracts,
- protected from malicious or failing tokens,
- private. Liquidity positions on public DEXs are public.

There is no guaranteed yield. OMEGA does not show invented APY figures. Fee history is shown only when it has
actually been observed on chain.

## Protecting a position, step by step

1. In **Vaults → Protected liquidity**, type the position number of a Uniswap v3 position in your wallet and press
   **Check position**. You see the pool, the price range and the liquidity. **Review move into vault** moves the
   position NFT into your vault (your wallet signs; no Omega fee).
2. To use the position later, type its number under **Use a position held by the vault** and choose: take everything
   out, remove part, collect fees, or move the position out.
3. **Show exact terms** first: how much liquidity is removed, the least you accept of each token (worked out from a
   simulation now minus your slippage), the deadline, whether the position is burned, and where the tokens go.
4. Enter your device passphrase. Your device key signs exactly those terms (vault action type 10, or type 9 to move
   the position out). The review checks the transaction again and your wallet sends it.

The tokens go into your vault and stay protected. Taking them out of the vault is a normal withdrawal, which shows
the vault withdrawal fee. Removing liquidity, collecting fees and moving the position have no Omega fee.

## What you see before adding liquidity

- Pool, tokens and their contract addresses
- Pool fee tier and current price range
- Amounts of each token you deposit
- Fees: provider, network gas, and any OMEGA service fee, listed separately
- Risks, including impermanent loss, in plain language

## Accounting

OMEGA keeps these apart and never mixes them: your principal, fees your position earned, any approved pool-creator
share, provider costs, and OMEGA earnings. Your principal is never counted as OMEGA revenue.

## Pool creation

Creating new pools, and any pool-creator fee share, requires a separate approved policy. It is not available.
