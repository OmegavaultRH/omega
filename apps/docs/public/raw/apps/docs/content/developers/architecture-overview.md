---
title: Architecture overview
section: developers
order: 1
summary: How OMEGA is put together, where authority lives, and where the trust boundaries are.
status: Live
---

# Architecture overview

The full architecture, with diagrams for every flow, is in **`docs/architecture.md`**. This page is the short tour.
If the two ever disagree, `docs/architecture.md` wins.

## Four principles

1. **Signing authority never leaves the client.** External wallets (EIP-1193 / EIP-6963) sign deposits and ordinary
   transactions. OMEGA device keys (ML-DSA) live encrypted on the device and sign vault actions locally. No server,
   relayer, keeper or admin can move user funds.
2. **The backend is a data service, not a custodian.** The API, indexer and settlement services read chain data,
   compute public aggregates and propose reward roots. Everything they publish can be recomputed from chain data.
3. **Modules fail independently.** Vaults, privacy pools, fee accounting and HoodLock are separate contracts with
   separate authority. HoodLock contracts are never modified.
4. **One domain model everywhere.** `@omega/domain` and `@omega/design` are shared by web, extension and mobile.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/marketing` | Public site and Privacy Lab (demo only, no signing) |
| `apps/web` | Web app |
| `apps/extension` | MV3 browser extension (in Chrome Web Store review; not distributed yet) |
| `apps/mobile` | Expo / React Native app |
| `apps/docs` | This documentation |
| `apps/ops` | Operational console (separate auth) |
| `services/api` | Public aggregate API |
| `services/indexer` | HoodLock and OMEGA events → SQLite, reorg-safe |
| `services/settlement` | Epochs, Merkle roots, reconciliation, buyback planning. Never signs |
| `services/relayer` | Scoped privacy-pool relay jobs and the pools' approval service (ASP); live at `relay.omegavault.tech` since 17 Dec 2026 |
| `services/monitoring` | Health, lag, discrepancies |
| `packages/domain` | Amounts, fee split, lifecycle, quotes, accounts, maturity registry, errors, missions |
| `packages/chain` | Chain registry, providers, EIP-6963, HoodLock / Uniswap / bridge adapters |
| `packages/crypto` | ML-DSA, key container, auth payload, pairing, backup verification, redaction |
| `packages/security` | Transaction decoding, findings, allowance scan, revoke builder |
| `packages/design` | Design tokens and components |
| `packages/sdk` | Typed facade and examples |
| `contracts/` | Foundry (economics, fees, vault and Solidity ML-DSA-65 verifier, privacy, dex), `stylus/` (Rust verifier, on hold), `circuits/` |

## Trust boundaries

- **Trusted for its own keys:** the user's device (app UI and encrypted key container).
- **Untrusted:** web pages and dApps, and the extension content script (which has no key access). Messages from the
  content script are validated by the service worker.
- **Observers, not authorities:** RPC providers, the OMEGA API and relayers. They can see IP addresses, queried
  addresses and timing. OMEGA does not claim to hide anyone's network identity.

## Flows documented in `docs/architecture.md`

Connect wallet · Vault authorization (PQ) · Recovery · Device pairing (QR) · Privacy transfer · Swap · Bridge
(canonical) · Fee collection → split · Weekly distribution.

## Decisions and status

- Decisions: `DECISIONS.md`, and ADRs in `docs/adr/`.
- Feature maturity: `packages/domain/src/maturity.ts` (single source of truth for status labels).
