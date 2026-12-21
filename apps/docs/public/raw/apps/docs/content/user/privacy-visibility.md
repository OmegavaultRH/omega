---
title: Privacy and visibility
section: user
order: 9
summary: Exactly what is public for each action, what a privacy pool can hide, and what it cannot.
status: Live
---

# Privacy and visibility

Privacy in OMEGA means **showing less**. It does not hide who you are, and OMEGA never promises that.

> Status: Live. OMEGA privacy pools for ETH and USDG are live on Robinhood Chain since 17 December 2026, together with
> private sends, private bridge-out and the OMEGA relayer. Shielded swaps are live too. Amounts are public in every privacy action.

## Privacy pools on Base

OMEGA has the same privacy pools on **Base**, for **ETH and USDC** (Circle's USDC, 6 decimals), both as ordinary and as
Quantum pools. The contracts are deployed and checked on Base. They open in the app once OMEGA's Base relayer
(`relay-base.omegavault.tech`) is running.

- **Separate from Robinhood Chain.** A Base pool only hides you among Base deposits. Notes, receive codes and the
  relayer are per network; nothing moves between the two networks.
- **The same fee.** 0.25% of each deposit, read from the pool; the relayer's fee and the small OMEGA fee on a private
  send are shown before you sign.
- **What you can do on Base:** deposit, private withdrawal (through the Base relayer or from your own wallet), private
  send to a receive code, emergency exit, and Quantum pool withdrawals.
- **Not on Base:** private bridge-out (it uses Arbitrum's bridge, which Base does not have) and private addresses
  (stealth addresses stay on Robinhood Chain).
- **Shielded swaps on Base** open when OMEGA's swap contract on Base switches on its Uniswap router, after a public
  two-day wait. The app shows the date until then.

## The short version

- A blockchain is public. Ordinary transactions show sender, recipient, token, amount and time to everyone.
- A privacy pool can hide **which deposit** a withdrawal came from. That is all it hides.
- Deposits and withdrawals themselves are still public.
- If you deposit 1.2345 tokens and withdraw 1.2345 tokens five minutes later, people can guess the link.
- Your IP address and timing can be seen by the services you talk to (see below).

## What is public, per action

### Deposit into a privacy pool

| Field | Visible on chain? |
| --- | --- |
| Depositor address | **Public** |
| Token | **Public** |
| Amount | **Public** |
| Time / block | **Public** |
| Note secret (what lets you spend later) | Hidden. Stays on your device |

### Private send from the pool

| Field | Visible on chain? |
| --- | --- |
| Which deposit paid for it | Hidden among deposits in the same pool, if the pool has enough deposits |
| Recipient | A new note in the pool, or a one-time stealth address. Not the recipient's known wallet |
| Token and amount | **Public** |
| Time / block | **Public** |
| Who sent the transaction (the OMEGA relayer) and its fee | **Public** |

### Withdraw from a privacy pool

| Field | Visible on chain? |
| --- | --- |
| Recipient address | **Public** |
| Token and amount | **Public** |
| Relayer and relayer fee (if used) | **Public** |
| Time / block | **Public** |
| Which deposit it came from | Hidden among deposits in the same pool, if the pool has enough deposits |

### Swap

| Field | Visible on chain? |
| --- | --- |
| Everything: trader, tokens, amounts, route, time | **Public** |

A swap on a public DEX is public, even if the funds came out of a privacy pool. A **shielded swap** pays for the swap
straight from a privacy-pool note and puts the output into a new note, so no public account of yours appears in it;
the tokens, amounts, route and time are still public. Shielded swaps are live since 18 Dec 2026. There is no private order routing. See [Swaps](swaps.md).

### Bridge

| Field | Visible on chain? |
| --- | --- |
| Source sender, token, amount, time | **Public** on the source chain |
| Destination recipient, amount, time | **Public** on the destination chain |
| Link between the two | **Public** (the bridge records it) |

**Private bridge-out** is live: it spends a privacy-pool note straight into the official withdrawal to Ethereum, so the
bridge message names the OMEGA adapter, not your account. The Ethereum recipient, amount and time stay public. A
deposit from Ethereum into a pool is an ordinary public deposit. See [Bridges](bridges.md).

## What weakens privacy

- **Small pools.** Hiding among 5 deposits is weak.
- **Unique amounts.** Withdraw common amounts, not exact matches of your deposit.
- **Timing.** Withdrawing right after depositing narrows the guess.
- **Gas payment.** If you pay withdrawal gas from your known wallet, you link yourself. A relayer can pay instead,
  but the relayer then sees the request.
- **Your own behavior.** Sending to an address linked to you, or posting about it.

## Network and service metadata

These parties can see your IP address, the addresses you look up, and when:

| Party | What it can observe |
| --- | --- |
| RPC provider (the node your app talks to) | IP, queried addresses and contracts, submitted transactions, timing |
| Relayer (optional, privacy withdrawals) | IP, withdrawal request, recipient, fee, timing. Never your note secret |
| OMEGA API (public data) | IP and which public pages or aggregates you request |
| Simulation or threat-feed providers (if used) | The transaction being checked and your address |
| Your wallet app | Whatever its own privacy policy says |

OMEGA does not hide your IP address or network identity and does not claim to. OMEGA does not put third-party trackers on
financial or privacy screens by default.

## Viewing and disclosure

You may be able to share a **viewing credential** that lets someone see specific notes, for example for
accounting. The app explains exactly what it reveals before you share it. This is planned for privacy pools.

## Lawful use

Privacy features are for lawful privacy. They are not designed or marketed for evading sanctions or legal
obligations.

:::details Technical detail
OMEGA privacy pools follow the Privacy Pools pattern: commitments in a Merkle tree, nullifiers to prevent double spend,
PLONK proofs, and an association-set root. Withdraw proofs bind a context (recipient, relayer, fee, chain id,
pool) so a relayer cannot change them. PLONK and BN254 are **not** quantum-resistant. See
`docs/privacy-notes.md`, `docs/quantum-privacy-pools.md` and
[Quantum resistance explained](quantum-resistance-explained.md).
:::
