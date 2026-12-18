---
title: Rewards and the $OMEGA token
section: user
order: 15
summary: The 40/50/10 rule, how weekly reward eligibility works, what the reward contract enforces and what is not decided.
status: Live
---

# Rewards and the $OMEGA token

> **`$OMEGA` launches on Pons, the launchpad on Robinhood Chain. The official address is published only on
> [omegavault.tech/token](https://omegavault.tech/token); until it appears there, no `$OMEGA` exists.** Any other
> token named OMEGA, and any site or person selling `$OMEGA` directly, is not official. See
> [Official support](official-support-and-anti-impersonation.md).

## What `$OMEGA` is for

`$OMEGA` is OMEGA's own token. Its defined use is **eligibility for weekly rewards from Omega product fees,
when locked on HoodLock**. Like every Pons launch, it has a fixed supply of 1,000,000,000 tokens with 18 decimals. Nothing else is
promised: no governance rights, no allocation, no listing.

You never need `$OMEGA` to use OMEGA's security tools.

## The fixed 40 / 50 / 10 rule

100% of Omega product fees (what OMEGA earns from its own services) are split:

| Share | Recipient | Purpose |
| --- | --- | --- |
| 40% | HoodLock | Buy `$LOCK` and verifiably burn it. Never paid out as cash rewards |
| 50% | Eligible `$OMEGA` lockers | Weekly distributions, once rewards start |
| 10% | Team and operations | Development, infrastructure, staff, operations |

**Not counted as earnings:** your deposits or principal, TVL, gas, third-party provider fees, pass-through amounts,
token-sale proceeds, and fees from trading `$OMEGA` itself. There is no team deduction before the split.

Omega product fees are charged and collected on chain: the fee and split contracts are deployed on Robinhood Chain
since 15 Dec 2026, and fees collect in the FeeCollector. The 40/50/10 split and the `$LOCK` buyback and burn are live
since 19 Dec 2026: once a fee is an hour old anyone can settle it into the three shares. `$LOCK` is HoodLock's token
(`0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94`), bought on the Uniswap v3 LOCK/WETH 1% pool
(`0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2`). `$OMEGA` is live
(`0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4`) and weekly rewards for `$OMEGA` locked on HoodLock are live since
19 Dec 2026. The [Transparency explorer](transparency-methodology.md) shows what has been split, bought,
burned and paid so far.

## Eligibility

- You must have `$OMEGA` **locked on HoodLock**. Holding it in a wallet is not enough.
- Eligibility is read from the HoodLock locker contract on Robinhood Chain
  (`0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f`).
- A lock counts only until its unlock time. A lock that has passed its unlock time but was not withdrawn does not
  count.
- The proposed default is: your share is proportional to your time-weighted locked balance during the week.

## What the reward contract enforces

The reward distributor is deployed on Robinhood Chain
(`0x34205fC63e418e7a1C1E0561a3b048678e07bCBB`). These rules are fixed in that contract:

- **Weeks** start Monday 00:00 UTC and last 7 days.
- **Check period:** each week's results (a Merkle root) are published after the week ends, and claims open only
  after a 2-day check period, during which a root that does not reproduce can be vetoed.
- **Claims:** rewards are claimed (pulled), not pushed. Anyone can submit a claim for an account, and the money always
  goes to the account in the published results. A failed claim can be retried.
- **Payout asset:** rewards are paid per asset, in the assets the 50% share received from the split. There is no
  conversion to one asset.
- **No expiry:** unclaimed rewards do not expire. An expiry could only be added for future weeks, must be at least
  90 days, and expired amounts can never go to the team.

## Set before weekly rewards start

Proposed defaults are in `docs/reward-policy.md`.

- Minimum lock duration
- Any lock multipliers

Any change will apply only to future weeks.

## No guaranteed yield

- Rewards depend entirely on real Omega product fees. If there are no earnings, there are no rewards.
- No APR or yield figure is published, because none exists.
- Locking tokens has its own risks: you cannot withdraw before unlock, and token prices can fall.
- If no one is eligible in an epoch, that epoch's 50% share is kept aside under the documented policy. It is not
  moved to the team.

## How you will be able to check it

Each week will publish a snapshot, the computation code and a Merkle root, so anyone can recompute it. There is a
challenge window before claims open. This is reproducible, but the root is still proposed by an OMEGA service, so we
do not call it fully trustless. See [Transparency methodology](transparency-methodology.md).

Legal: [Rewards disclosure](../legal/rewards-disclosure.md).
