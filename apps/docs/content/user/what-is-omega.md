---
title: What is OMEGA
section: user
order: 1
summary: What OMEGA protects, what it does not protect, and where each part stands today.
status: Live
---

# What is OMEGA

OMEGA is a security and privacy layer for digital assets. It starts on Robinhood Chain.

OMEGA is an independent branch of the HoodLock ecosystem. It has its own brand, its own contracts and its own
planned token, `$OMEGA`. HoodLock keeps its own identity, contracts and `$LOCK` token. OMEGA is not a rebrand of
HoodLock, and OMEGA never modifies HoodLock contracts.

You can keep your existing wallet: OMEGA connects to it and your wallet signs. Or create a wallet right in your
browser at [app.omegavault.tech](https://app.omegavault.tech), with nothing to install: the web app has a built-in
wallet, with keys encrypted on your device and never sent to OMEGA's servers.

## Current state

Every OMEGA feature carries one of three labels: **Live** (works today on Robinhood Chain mainnet with your own
wallet), **Launching soon** (built, opens after a last step such as a contract deployment, a public waiting period or
an app update) or **Coming soon** (opens after the remaining steps, such as a deployment or a store
release). OMEGA's core contracts are deployed on Robinhood Chain mainnet since 15 Dec 2026; see
[Contracts](../developers/contracts.md) for the official addresses.

| Product | Status |
| --- | --- |
| Transaction screening, allowance review, lookalike checks | Live |
| Swaps for any token through the Omega swap contract (Omega DEX) | Live |
| Canonical bridge, partner bridges (Across, Relay) | Live |
| HoodLock lock explorer, lock, extend and withdraw | Live |
| Stealth addresses (standard ERC-5564 contracts) | Live |
| Encrypted local key storage, missions | Live |
| Web app and its built-in wallet, transparency explorer, public API | Live |
| Quantum-resistant vaults (ML-DSA authorization) | Live |
| Vault recovery, linking a second device, protected liquidity | Live |
| Privacy pools and Quantum Privacy Pools (ETH, USDG), private sends, private bridge-out, relayer | Live |
| Adjustable fees | Live |
| Shielded swaps from a privacy pool | Live |
| 40/50/10 revenue split, `$LOCK` buyback and burn | Live |
| SDK on npm | {{status:sdkOnNpm}} |
| Omega's own bridge between Robinhood Chain and Ethereum | Launching soon |
| Weekly rewards for locked `$OMEGA` | Live |
| `$OMEGA` token (`0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4`, on Pons) | Live |
| Browser extension for Chrome and Firefox ([install guide](browser-extension.md)) | Live |
| Omega Wallet phone app in the App Store and Google Play ([about the app](omega-wallet-app.md)) | Launching soon |
| WalletConnect in the web app (connect a phone wallet by QR code) | Live |

These labels come from the feature registry in `packages/domain/src/maturity.ts`, which every OMEGA surface uses.

## What OMEGA is meant to protect

- **Assets you deliberately move into an OMEGA vault.** Vault actions need a post-quantum (ML-DSA) signature
  from one of your enrolled devices. A stolen ordinary wallet key alone cannot withdraw from the vault.
  See [Vaults vs wallet balances](vaults-vs-wallet-balances.md).
- **Your local secrets.** Device keys are generated on your device and stored encrypted. They are never uploaded.
  See [Key custody](key-custody.md).
- **Your attention at the moment of signing.** Screening explains what a transaction or approval does before you
  sign it in a supported flow. See [Wallet security screening](wallet-security-screening.md).
- **Some of your on-chain information.** Stealth addresses (Live) hide which account a payment is for. Privacy
  pools (Live) can hide the link between a deposit and a withdrawal, within real limits. See [Privacy and visibility](privacy-visibility.md).

## What OMEGA does not protect

- **Your ordinary wallet balances.** Money that stays in MetaMask or any other wallet is not protected by OMEGA.
  Not against theft, and not against future quantum attacks.
- **Existing HoodLock locks.** OMEGA does not add quantum protection to locks that already exist.
- **The chain itself.** Robinhood Chain consensus, the Ethereum settlement layer, bridges and token contracts
  use classical cryptography. OMEGA cannot change that.
- **Your network identity.** OMEGA does not hide who you are on the network. RPC providers, relayers and the OMEGA API can
  see IP addresses, queried addresses and timing.
- **Market and protocol losses.** Price changes, impermanent loss, bugs in third-party DEXs or bridges are not
  covered.
- **Mistakes you confirm.** If you approve a transaction, it executes. OMEGA cannot reverse it.

## Principles

- No admin, team member, relayer or server can move your funds.
- Core security tools are free. You never need `$OMEGA` to use them.
- Paid services (for example a swap) show their fee before you confirm. Network gas is shown separately.
- Omega fees are read live from one on-chain fee table and are never above 1%. See [Fees](fees.md).
- We never claim anything is safe against every future quantum attack.

## Where to go next

- [Getting started](getting-started.md)
- [Supported networks and wallets](supported-networks-and-wallets.md)
- [Known limitations](../developers/known-limitations.md)
