---
title: Transparency methodology
section: user
order: 16
summary: Where Transparency explorer numbers come from, how fresh they are, and how they are reconciled.
status: Live
---

# Transparency methodology

The Transparency explorer shows Omega product fees, the 40/50/10 split, `$LOCK` buybacks and burns, weekly rewards
and team allocations. It needs no wallet.

> **Status: Live.** Omega's fee contracts are deployed on Robinhood Chain (since 15 Dec 2026). Fee receipts fill as fees
> arrive, and split views fill as fees are settled (the split and the `$LOCK` buyback are live since 19 Dec 2026). A view
> with nothing confirmed yet says "No data yet", not sample numbers. Weekly rewards have not started, so no reward has been
> paid yet. HoodLock's on-chain lock history is shown too, read-only.

## Data sources

| Data | Source |
| --- | --- |
| Fee receipts and splits | Events from OMEGA's FeeCollector and RevenueRouter on Robinhood Chain |
| Buybacks and burns | Events and transactions from OMEGA buyback contracts, checked against the `$LOCK` token (`0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94`, Uniswap v3 LOCK/WETH 1% pool `0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2`). Live since 19 Dec 2026 |
| Reward eligibility | HoodLock locker events on Robinhood Chain |
| Reward roots and claims | OMEGA's RewardDistributor on Robinhood Chain (no rewards paid yet) |
| Prices (secondary only) | A named price source, with a timestamp |

Amounts are shown in the token's own units first. Fiat values are secondary, always with source and time. Different
tokens are never added together without a stated conversion.

## What every chart and table shows

- Data source (contract and event)
- Time range and **block range**
- **Freshness**: the latest indexed block and how far behind the chain head it is
- Links to an independent explorer (Blockscout) for each transaction

## Finality and reorgs

The indexer records each event by chain, block, transaction and log index, so nothing is counted twice. Recent
blocks can be reorganized. Numbers based on blocks that are not yet final are marked **pending**.

## Reconciliation

A reconciliation job compares contract balances and liabilities with indexed records. Any discrepancy is **shown**
on the explorer, not hidden. If the indexer is behind or an RPC fails, the page says so.

## What is not shown

- No private pool data, note ids or viewing keys.
- No link between privacy-pool activity and reward eligibility.
- Per-wallet reward details only when you request your own.
- No personal salary data in the team ledger. Team transfers show amount, asset, destination and status.

## Exports

Aggregate data is downloadable as CSV and JSON from the public API, for example
`https://api.omegavault.tech/v1/export/hoodlock-events.csv`. See [API](../developers/api.md).

## Reproducing rewards

For each epoch: the snapshot JSON, the computation code and the Merkle root are published. You can rebuild the
eligibility from HoodLock events and check the root yourself.

:::details Technical detail
HoodLock's `locksByOwner` list is not pruned when a lock changes owner, so eligibility reads `locks[id].owner` and
`withdrawn` and reconstructs time-weighted balances from `Locked`, `Withdrawn`, `Extended` and
`LockOwnershipTransferred` events. There is no historical-balance call on the locker. See
[HoodLock integration](../developers/hoodlock-integration.md).
:::
