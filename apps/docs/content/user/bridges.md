---
title: Bridges
section: user
order: 12
summary: Moving assets between Robinhood Chain, Ethereum and 13 more networks, real timings, and each route's trust model.
status: Live
---

# Bridges

> Status: Live. The canonical Arbitrum bridge is verified from Robinhood's docs. Omega builds deposits,
> withdrawals and the Ethereum claim for your own wallet to sign, and tracks the challenge period (about 6.4 days).
> Across and Relay are also Live and compared side by side with the canonical bridge. Withdrawals to Ethereum and
> Across transfers go through small Omega contracts that take the 0.10% Omega fee shown on the review; deposits from
> Deposits from Ethereum (official bridge and Across) and Relay transfers from Robinhood Chain carry a 0.10% Omega fee. Omega's own bridge is launching soon. Private bridge-out
> (from a privacy pool to Ethereum) is live.

## The canonical bridge

Robinhood Chain is an Arbitrum Orbit chain. Its official bridge to Ethereum is the Arbitrum canonical bridge.

| Direction | Typical time (official docs) | What you need to do |
| --- | --- | --- |
| Ethereum → Robinhood Chain (deposit) | about 10 minutes | Sign once on Ethereum. Usually completes automatically |
| Robinhood Chain → Ethereum (withdrawal) | about **6.4 days** (official docs round this to 7), then a claim | Sign on Robinhood Chain, wait the challenge period, then **claim on Ethereum** (a second transaction, with Ethereum gas) |

**Trust model:** a rollup bridge. It inherits Ethereum's security plus fraud proofs. No third party holds your
funds in the middle.

### When a deposit's second leg fails

A deposit creates a "retryable ticket" on Robinhood Chain. If it does not execute automatically, you can redeem it
manually. **You must do this within 7 days**, or it can expire. OMEGA shows this as **Claim required**.

## Bridge statuses in OMEGA

| Status | Meaning |
| --- | --- |
| Source submitted | Your transaction is sent on the source chain |
| Source finalized | It is final on the source chain |
| Relaying | Waiting for the message (deposit relay, or the challenge period of about 6.4 days) |
| Destination submitted | The claim or auto-redeem is sent |
| Destination finalized | Done. Funds are on the destination chain |
| Claim required | You need to act (claim on Ethereum, or redeem a ticket) |
| Refunded | The bridge returned the funds |
| Unknown | We cannot determine the state. Check the explorer links; do not resend |

OMEGA never marks a bridge as complete before the destination side is final. It keeps both chains' transaction
hashes on your device so you can resume after closing the app.

## Partner bridges: Across and Relay (Live)

Across and Relay are quoted side by side with the canonical bridge, with fee, time and trust model for each.

| Route | Trust model | Typical speed | In OMEGA |
| --- | --- | --- | --- |
| Across | Intent / relayer network. A relayer fronts the funds and is repaid later. You trust the relayer system and its settlement | seconds to minutes | Live. OMEGA builds the deposit for Across's pinned SpokePool contract |
| Relay | Intent / relayer network, same idea | seconds to minutes | Live. The deposit comes from Relay's API and is accepted only for Relay's pinned depository and a matching order |

### Where you can go

From Robinhood Chain, Across goes to 14 destinations. Which assets you can send depends on the destination:
ETH and WETH arrive as WETH (or ETH) where the chain has canonical WETH, and USDG arrives as native USDC where the
chain has native USDC.

| Destination | ETH / WETH | USDG (arrives as USDC) |
| --- | --- | --- |
| Ethereum | Yes | Yes |
| Base | Yes | Yes |
| Arbitrum One | Yes | Yes |
| OP Mainnet | Yes | Yes |
| Polygon | Yes | Yes |
| Unichain | Yes | Yes |
| Linea | Yes | Yes |
| World Chain | Yes | Yes |
| Ink | Yes | Yes |
| zkSync Era | Yes | No |
| BNB Chain | Yes | No |
| Avalanche | No | Yes |
| HyperEVM | No | Yes |
| Monad | No | Yes |

Relay is quoted next to Across where Relay offers the same route. From Ethereum to Robinhood Chain you can send ETH,
WETH or USDC with a partner bridge. A partner bridge is public on both sides, like every bridge (see Privacy below).

Before your wallet signs, OMEGA decodes each partner deposit and checks it against your request (recipient, output
token, destination chain). Fills are tracked read-only.

**Omega fee:** Across deposits go through a small Omega contract that takes 0.10% first (the Across quote is then for
the amount after the fee). Relay transfers from Robinhood Chain go through the Omega Relay contract, which takes the same
0.10% Omega fee and sends the rest to Relay. Deposits from Ethereum go through Omega's Ethereum contracts, with the same 0.10% fee; the fee is
sent on to Omega's fee contract on Robinhood Chain. USDC sent with Across from Ethereum has no Omega fee for now.
Withdrawals on the canonical bridge go through
Omega's official-bridge contract, which takes 0.10% and passes the rest to the bridge. See [Fees](fees.md).

## Omega bridge (Launching soon)

Omega's own bridge between Robinhood Chain and Ethereum. It is built and tested, but not deployed yet: you cannot
use it today.

How it works, in plain words:

1. **You lock your money** in the Omega bridge contract on the chain you send from. You also say exactly how much
   the recipient must get on the other chain, and by when (one hour by default).
2. **A relayer pays the recipient** on the other chain, from the relayer's own money. Relayers are independent; Omega
   may run one too.
3. **The chains confirm it.** The other chain sends a message back through the chains' own official messaging (the
   same system the canonical bridge uses). Only when that message arrives does the relayer get your locked money.
4. **If nobody pays the recipient in time**, you get everything back, the Omega fee included. Anyone can start the
   refund on the other chain after the deadline; if that message never comes, you can take your money back
   yourself after a waiting period (10 days), with no message at all.

| | Robinhood Chain → Ethereum | Ethereum → Robinhood Chain |
| --- | --- | --- |
| Recipient paid | when a relayer takes it (usually minutes) | when a relayer takes it (usually minutes) |
| Relayer repaid | about 10 minutes later | about 6.4 days later (the safety period) |
| Refund if nobody takes it | about 10 minutes after the deadline is closed | about 6.4 days after it is closed, or after 10 days without any message |

**Trust model:** no Omega key and no Omega reserve. Your locked money can only go to a relayer after the official
rollup messaging confirms the payment, or back to you. Limits per transfer and per day keep the amount at risk
small. Omega can pause new transfers in an emergency; refunds and payouts keep working.

**Omega fee:** 0.10% (the planned value, set in the same fee table as every Omega fee, never above 1%). It
is held with your transfer and paid only when your transfer is delivered. A refunded transfer pays no Omega fee.

**Privacy:** none. Both sides are public, and the two sides can be linked by amount, time and address.

### Not integrated

| Route | Why not |
| --- | --- |
| Chainlink CCIP | Its contracts are verified on Robinhood Chain, but OMEGA has not integrated it |
| Stargate (LayerZero) | Not deployed for Robinhood Chain |
| LI.FI, 0x and other aggregators | Not integrated. They add another party on top of the bridges above |

## Privacy

Bridges are public on both sides, and the link between sides is public. This includes the Omega bridge.

**Private bridge-out** (Live since 17 Dec 2026) spends a privacy-pool note straight into the official withdrawal to
Ethereum, so the bridge message names the OMEGA adapter, not your account. The Ethereum recipient, amount and time stay
public, and the claim on Ethereum still takes about 6.4 days. Fee: 0.10% on top of network cost. Deposits from Ethereum
into a pool are ordinary public deposits; there is no route that is private on both sides.

:::details Technical detail
Canonical L2 contracts: L2 Gateway Router `0x1E324B9316138CA9a73F960213621AD1aaf01B89`, L2 WETH Gateway
`0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055`. Ethereum side: Delayed Inbox
`0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D`, Outbox `0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9`, L1 Gateway Router
`0x6a2E3a1e16FC29f27Ce61429746D558d656975bB`. Source: official Robinhood Chain docs, recorded in
`docs/chain-support-matrix.md`.
:::
