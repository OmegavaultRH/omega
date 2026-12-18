---
title: Risk disclosures
section: legal
order: 3
summary: Plain-English list of the risks of using OMEGA and the systems it connects to.
status: Coming soon
---

# Risk disclosures

Using OMEGA and blockchains can lose you money. Read this before using any feature with real funds.

## Product status

- Each OMEGA feature shows its status: Live, Launching soon or Coming soon. OMEGA's core contracts are deployed on
  Robinhood Chain mainnet (since 15 Dec 2026); only features labeled Live can be used.
- Do not use testnet features with real funds.
- Smart contracts can have bugs. Use at your own risk.

## Key loss

- OMEGA is non-custodial. If you lose all enrolled devices and your recovery key, your vault assets are lost.
  Nobody, including OMEGA, can recover them.
- If someone gets your wallet key, they can take your **wallet** balance. Only assets in an OMEGA vault have vault
  protection.

## Smart contract and cryptography risk

- Contracts can have bugs. Bugs can cause total loss.
- Post-quantum signatures (ML-DSA, FIPS 204) are relatively new. Implementations may have flaws.
- Chain consensus, bridges, token contracts, ordinary wallets and privacy proofs remain classically secured. OMEGA
  never claims to be safe against every future quantum attack.

## Privacy limits

- Blockchains are public. Privacy pools hide only some links and may fail to do so with small pools, distinctive
  amounts or timing.
- RPC providers, relayers and OMEGA services can see your IP address and requests.
- OMEGA does not hide who you are.

## Screening limits

Screening can miss threats and can raise false alarms. "No known risk found" does not mean safe. OMEGA cannot block
transactions you sign elsewhere.

## Market and protocol risk

- Token prices can fall to zero. Swaps can execute at worse prices, down to your minimum received. Front-running
  exists.
- Liquidity positions can suffer impermanent loss. "Protected liquidity" does not protect against it.
- Bridges can fail, delay or be exploited. Withdrawals to Ethereum through the canonical bridge take about 6.4 days
  and need a claim.
- Third-party protocols, tokens and chains can change, pause or fail.

## Network risk

Robinhood Chain can halt, reorganize recent blocks or have congestion. Gas costs vary. Transactions can fail and still
cost gas.

## Token and reward risk

See the [rewards disclosure](./rewards-disclosure.md). The official $OMEGA address is published only on omegavault.tech/token; until it
appears there, no $OMEGA exists. Rewards, if any, are not guaranteed.

## Regulatory risk

Laws on digital assets, privacy tools and tokens differ by jurisdiction and change. Some features may be
unavailable to you.

## Impersonation

Scammers may impersonate OMEGA. Support never asks for seeds or keys. Use only links in the official registry.
