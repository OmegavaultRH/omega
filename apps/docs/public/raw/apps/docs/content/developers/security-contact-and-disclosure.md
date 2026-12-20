---
title: Security contact and disclosure
section: developers
order: 10
summary: How to report a vulnerability, what is in scope and what OMEGA commits to.
status: Coming soon
---

# Security contact and disclosure

> **Contact: the team on Telegram, [t.me/omegavault](https://t.me/omegavault)** (or X, [@OmegaVault_](https://x.com/OmegaVault_)).
> Ask for a private channel first and send no details in public chats. These are the only official channels.

## Scope

- OMEGA contracts in `contracts/` (economics, fees, vault, ML-DSA verifier, swap, privacy pools, circuits)
- OMEGA apps: web, extension, mobile, marketing, docs, ops console
- OMEGA services: API, indexer, settlement, relayer, monitoring
- OMEGA packages: domain, chain, crypto, security, privacy, design, sdk (the SDK packages also as published on npm
  under `@omegavaultrh`)

Out of scope: HoodLock contracts (report to HoodLock), Robinhood Chain itself, third-party wallets, DEXs and bridges.

## How to report

1. Send a description, affected component and version, reproduction steps and impact.
2. Do not include anyone's private keys or seed phrases. Use test keys.
3. Do not test against real user funds or mainnet. Use a local chain.
4. Give us reasonable time to fix before public disclosure.

## What we commit to

- Acknowledge receipt within 2 working days and assess severity within 5 working days.
- Keep you informed through triage, fix and release.
- Credit you, if you want, when the fix is disclosed.
- Publish an incident or advisory entry on the [status page](../status/index.md) when users are affected.

## Bug bounty

There is no bug bounty program. If one is created, its terms will be published here.

## Security never asks for secrets

OMEGA security staff will never ask you for a seed phrase, private key, device key, recovery key or note secret.
