---
title: Status
section: status
order: 1
summary: Service status and incident history. The live status page is omegavault.tech/status.
status: Live
---

# Status

## Current state

**Live status: [omegavault.tech/status](https://omegavault.tech/status)** (reads the public API's `/v1/health` and
`/v1/status`, including the indexer's lag behind the finalized block, every minute).

The website, web app (with its built-in wallet), docs and the public API with its indexer are hosted (2026-12-14). OMEGA's
core contracts are deployed on Robinhood Chain mainnet (15 Dec 2026): the fee table, fee collector, revenue split,
vaults and the bridge, send and swap fee contracts. Omega swaps are live (16 Dec 2026).
Privacy pools are live (17 Dec 2026): the ETH and USDG pools, private sends and private bridge-out, with the relayer
hosted at `relay.omegavault.tech`. Shielded swaps are live since 18 Dec 2026, as is WalletConnect in the web app and
Across to 14 destinations. The 40/50/10 revenue split and the `$LOCK` buyback and burn are live since 19 Dec 2026.
The weekly rewards are live; each week's results are published on chain after the week ends.

Last updated: 2026-12-19.

## Components

| Component | State |
| --- | --- |
| Website | Hosted |
| Web app | Hosted |
| Docs | Hosted |
| Public API | Hosted (live state on the status page) |
| Indexer (Robinhood Chain 4663) | Hosted (lag on the status page) |
| Settlement | Not deployed |
| Relayer (`relay.omegavault.tech`) | Hosted |
| OMEGA contracts (Robinhood Chain 4663) | Deployed (see [Contracts](../developers/contracts.md)) |
| Browser extension | Live: version 0.1.3 on the [official GitHub release](https://github.com/OmegavaultRH/omega/releases/tag/extension-v0.1.3) for Chrome and Firefox |
| Mobile app (Omega Wallet) | Being prepared for the App Store and Google Play |

### External dependencies (shown for context, not monitored by OMEGA yet)

| Dependency | Notes |
| --- | --- |
| Robinhood Chain RPC (public) | Rate-limited public endpoint |
| Robinhood Chain explorer (Blockscout) | Used for transaction links |
| HoodLock RobinhoodLocker | External contract OMEGA reads |

## How this page will work

Each component will show one of:

| State | Meaning |
| --- | --- |
| Operational | Responding normally, data fresh |
| Degraded | Slow, or data behind the chain head. The lag in blocks and time is shown |
| Partial outage | Some functions unavailable |
| Major outage | Unavailable |
| Maintenance | Planned work, announced in advance |

For data services, the page shows the latest indexed block, the finalized block and the lag. These come from the
same monitoring the operations console uses, not from manual input.

## Incident history

No incidents published.

Each future incident entry will include: start and end time (UTC), affected components, user impact, whether any
funds were at risk, what happened, what we changed, and links to on-chain transactions where relevant.

Security incidents are disclosed here once users can act safely. See
[Security contact and disclosure](../developers/security-contact-and-disclosure.md).
