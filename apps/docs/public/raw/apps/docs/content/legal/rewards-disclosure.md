---
title: Rewards disclosure
section: legal
order: 4
summary: Disclosure for $OMEGA locker rewards. The official address is published only on omegavault.tech/token.
status: Coming soon
---

# Rewards disclosure

## 1. The token

$OMEGA launches on Pons (Robinhood Chain) with the fixed Pons supply of 1,000,000,000 tokens. The official address is
published only on omegavault.tech/token; until it appears there, no $OMEGA exists. We run no sale or allocation and
announce no price or listing. Any other token named OMEGA, and any direct offer of $OMEGA, is not from us.

## 2. The allocation rule

100% of Omega product fees (OMEGA's own earnings from its services) are allocated: 40% to buy and verifiably burn HoodLock's
$LOCK token, 50% to eligible $OMEGA lockers, 10% to team and operations. Earnings exclude user principal, deposits,
TVL, gas, third-party fees, pass-through amounts, token-sale proceeds and fees from trading $OMEGA. Omega product fees are charged and collected on chain since 15 Dec 2026; since 19 Dec 2026 they are
split into the three shares by contract and the $LOCK buyback and burn is live. Until weekly rewards start, the 50% share
waits in the reward distributor. Weekly rewards start once $OMEGA has
launched and the rewards plan is signed. The Transparency explorer shows what has been paid.

## 3. Eligibility

Only $OMEGA locked on HoodLock (Robinhood Chain locker `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f`) is eligible.
Holding $OMEGA in a wallet is not. Locking is done in HoodLock's contract, under HoodLock's terms, and locked tokens
cannot be withdrawn before their unlock time.

## 4. Nothing is guaranteed

- Rewards depend entirely on actual Omega product fees, which may be zero.
- No yield, APR or return is promised or implied.
- Reward amounts depend on how much others lock.
- Token value can fall to zero, including while locked.
- The 40% buyback is not price support.

## 5. Parameters

The deployed reward contract enforces: weeks starting Monday 00:00 UTC; a 2-day check period after each week's results
are published, before claims open; rewards are claimed, per asset, in the assets the 50% share received; unclaimed
rewards do not expire (an expiry could only be added for future weeks, at least 90 days, never to the team's benefit).
Minimum lock duration and any multipliers are set before weekly rewards start; the proposed defaults are documented in
the reward policy. Changes apply only to future weeks.

## 6. How rewards are computed

Weekly snapshots are computed off chain from public HoodLock events, published with code and a Merkle root, and
open to challenge before claims start. This is reproducible but not trustless.

## 7. Taxes

Rewards may be taxable. We do not give tax advice.

## 8. Regulatory status

This disclosure makes no claim about the regulatory status of $OMEGA or its rewards. Laws on digital assets differ by
jurisdiction and change; see the [risk disclosures](./risk-disclosures.md).
