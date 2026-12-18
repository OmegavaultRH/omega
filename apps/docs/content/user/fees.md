---
title: Fees
section: user
order: 14
summary: Core security is free. Service fees are shown before you confirm. Gas is separate.
status: Live
---

# Fees

> Status: Live. The Omega fee table is deployed on Robinhood Chain (15 Dec 2026) and its fees apply now. Today the fee
> is charged on swaps, official-bridge withdrawals, Across transfers, HoodLock locks, sends through Omega and vault
> withdrawals, and on privacy-pool deposits, private sends, private bridge-out (live since 17 Dec 2026) and shielded
> swaps (live since 18 Dec 2026). Relay transfers from Robinhood Chain go through the Omega Relay contract (0.10%, live since
> 18 Dec 2026). Deposits from Ethereum (official bridge and Across) go through Omega's Ethereum contracts
> (0.10%, live since 18 Dec 2026). Every review screen shows the fee before you confirm.

## Free

These have no Omega fee and never require `$OMEGA`:

- Wallet security screening and allowance review
- Vault recovery (including its waiting period)
- Device pairing
- Reading public data and the Transparency explorer
- Vault creation (0% at launch; you still pay network gas)
- Ordinary sends (0% at launch)

There is no subscription and no premium security tier.

## Omega fees (current)

One on-chain fee table (`OmegaFeeConfig`, `0x63380b032F05Cfe174beb0e70C843870C8F67aD2` on Robinhood Chain) holds
every Omega fee. These are the rates in it today; no change is announced.

| Product | Fee |
| --- | --- |
| Swap | 0.30% |
| Swap between stablecoins | 0.10% |
| Shielded swap | 0.50% |
| Privacy-pool deposit (private balance) | 0.25% |
| Private send and private bridge-out | 0.10%, on top of network cost |
| Fast bridge (Relay), from Robinhood Chain | 0.10% |
| Official bridge, when sent through Omega | 0.10% |
| Across, when sent through Omega | 0.10% |
| Omega bridge (launching soon), charged only when delivered | 0.10% |
| Stealth send | 0.10% |
| Ordinary send | 0% |
| HoodLock lock made through Omega | 0.10% of the locked amount |
| Vault creation | 0% |
| Vault withdrawal | 0.10% |

The rules:

- **No Omega fee can ever be above 1.00%.** The cap is fixed in the contract.
- **Increases are announced 48 hours ahead** (the notice period can be set between 24 hours and 14 days). Lower fees
  apply at once.
- An emergency switch can set every fee to 0.
- The fee is shown, in token units, on the review screen **before** you confirm. It is a separate line, never
  hidden in the exchange rate.
- If you retry a failed action, you are not charged twice.

The live table, as served by the public API: `https://api.omegavault.tech/v1/fees`.

## Costs that are not OMEGA fees

| Cost | Who receives it |
| --- | --- |
| Network gas on Robinhood Chain | The chain |
| Gas on Ethereum (for example a bridge claim) | Ethereum |
| DEX pool fee | Liquidity providers of that pool |
| Bridge or relayer fee | That provider |
| HoodLock's own lock fee (0.005 ETH per lock, read from the contract on 2026-12-15) | HoodLock |

These are shown separately and are never counted as OMEGA earnings.

## Where service fees go

100% of Omega product fees (swaps, bridges, sends, privacy actions, vault and HoodLock actions made through
OMEGA) are split by a fixed rule:

| Share | Recipient |
| --- | --- |
| 40% | HoodLock: used only to buy `$LOCK` and verifiably burn it |
| 50% | Eligible `$OMEGA` lockers on HoodLock, as weekly rewards |
| 10% | Team and operations |

Every fee collects in the FeeCollector on Robinhood Chain and is split by contract. The split and the `$LOCK` buyback
and burn and the weekly rewards for `$OMEGA` lockers are live (since 19 Dec 2026). The 50% share is paid out per UTC
week to wallets with `$OMEGA` locked on HoodLock.

See [Rewards and the $OMEGA token](rewards-and-omega-token.md) and
[Transparency methodology](transparency-methodology.md).

:::details Technical detail
Fees go to a FeeCollector contract (`0x94A4c869f80da278305D91D6D46985E10A89CD82`) with a unique receipt id. Swap, bridge, Across and send fees are taken by small
Omega contracts the transaction goes through (the swap fee goes first to a fee sink that anyone can flush into the
FeeCollector); HoodLock and vault fees are a separate exact-amount transfer shown on
the same review. After a 1-hour delay anyone can settle collected fees, and the RevenueRouter splits them 4000 / 5000
/ 1000 basis points into the buyback reserve, the reward distributor and the team ledger. The `$LOCK` buyback
contract is connected to the buyback reserve (since 19 Dec 2026), so settling is open. Rounding dust (at most 2 base units) is carried forward per chain and asset, never assigned to anyone.
Fee-on-transfer and rebasing tokens are rejected. See [Contracts](../developers/contracts.md).
:::
