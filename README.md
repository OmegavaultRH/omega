# OMEGA

Self-custodial finance on Robinhood Chain (chain id 4663): swaps, bridges, post-quantum vaults, privacy pools and
shielded actions, with every Omega fee in one public, capped, timelocked table.

- Website: https://omegavault.tech
- Web app: https://app.omegavault.tech
- Relayer and association-set service: https://relay.omegavault.tech
- Public API: https://api.omegavault.tech

What each surface may claim comes from one registry, [`packages/domain/src/maturity.ts`](packages/domain/src/maturity.ts),
rendered as [`FEATURE_MATRIX.md`](FEATURE_MATRIX.md). It uses three labels only: **Live** (works today on mainnet with
your own wallet), **Launching soon** (built, ships with an Omega contract deployment or timelock) and **Coming soon**
(ships with a later step, such as a store release or a token launch). This README follows it.

## What is different here

### Post-quantum vaults (Live)
An Omega vault is a contract with **no owner, no admin, no pause, no upgrade and no delegatecall**
(`contracts/src/vault/OmegaVault.sol`). Every action that moves money needs an **ML-DSA-65 (FIPS 204)** signature from
a device key that is generated and kept encrypted in your browser. The signature is checked **on chain by a
pure-Solidity ML-DSA-65 verifier** (`contracts/src/vault/MLDSA65Verifier.sol`, about 7.2M gas per check), so an
attacker who can break secp256k1 still cannot authorize a vault spend. Devices are paired by QR code; recovery uses a
separate kit with a waiting period that any active device can cancel. Uniswap position NFTs can be held in a vault and
withdrawn only with a device signature over the exact terms (protected liquidity).

What this does not do: the chain, its sequencer and the wallet that pays gas still use classical cryptography. Only
the vault's spend authorization is post-quantum.

### Privacy pools with association sets (Live since 2026-12-17)
ETH and USDG pools on Robinhood Chain (`contracts/src/privacy/`). Withdrawals use **PLONK proofs made in your
browser** over the public Hermez Powers of Tau (54 contributions plus a beacon), so there is **no Omega setup
ceremony and no setup secret**. Each withdrawal proves membership in an **association set** published by the pool's
approval service (ASP), so users can show their funds are not linked to deposits the ASP left out. Any deposit can
always be taken back publicly to the address that made it (ragequit), whether or not the ASP approves it.

**Quantum Privacy Pools** (`QuantumAuthPrivacyPool.sol`) put a one-time ML-DSA public-key hash inside every note's
commitment. Every spend path, ragequit included, also needs a valid ML-DSA signature bound to the chain, pool, scope
and the full withdrawal statement. Only spend authorization is post-quantum; the proof system and note encryption
stay classical.

Privacy here means the deposit and withdrawal accounts are not linked on chain. **Amounts, tokens and timing stay
public.**

### Shielded actions in one transaction (Live)
A privacy-pool note can be spent **straight into an action** in a single transaction, so no public account of yours
appears in it (`contracts/src/privacy/actions/`):
- **Shielded swaps** (live since 2026-12-18): note → Uniswap v3 swap → new note in another pool. The new note carries
  an exit you choose, so it can always be withdrawn publicly in full.
- **Private sends**: note → any address.
- **Private bridge-out**: note → canonical Robinhood Chain → Ethereum withdrawal; the bridge message names the
  adapter, not you.

The proof commits to the **highest fee you accept** (`maxFeeBps`), so a later fee increase can never apply to an
action you already proved. The Omega relayer can submit it for you; if it cannot be reached, you submit it yourself.

### One governed fee table, hard-capped at 1% (Live)
Every Omega fee lives in one on-chain table, `contracts/src/economics/OmegaFeeConfig.sol`, with rules fixed in code:
- no product can ever exceed **1% (100 bps)**, checked when a change is queued and again when it applies;
- **decreases are immediate; increases wait a public timelock** (48 h today, always between 24 h and 14 days, and
  shortening the timelock is itself timelocked);
- an emergency switch sets every fee to 0; restoring them goes through the timelock again;
- no upgrade path, no funds held, no external calls.

Current rates and where they are charged: [`docs/economics/fees.md`](docs/economics/fees.md). Every review screen
shows the fee, read live from the table, before you approve.

### A verification layer that does not take partner APIs at their word
`packages/security` decodes every transaction before your wallet signs it. Partner bridge deposits (Across, Relay)
are only recognised at **pinned contract addresses**, decoded locally, and compared fact by fact with what you asked
for: recipient, output token, destination chain, amounts, depositor. Any failed check blocks signing
(`packages/security/src/partnerBridge.ts`). Where a fact can only come from the partner (a Relay order's destination
and recipient), the review labels it as partner-attested instead of presenting it as verified. Swaps, approvals,
permits, multicalls, privacy-pool and fee-wrapper calls get the same local decoding, plus token-risk checks
(sell simulation, owner switches, lookalike names) and address-poisoning checks. The best verdict is "no known risk
found", never "safe".

### Deploy by plan, fingerprint checked in the browser
Contracts are never deployed by a server or a pasted private key. `contracts/script/deploy/plan.mjs` runs the Foundry
deploy scripts on a local fork of the live chain and writes a plan: every transaction, the expected runtime bytecode
hash of every contract, the config file hash and the source-tree hash, summarised as one **plan fingerprint**. The
founder opens `/admin/deploy` in the web app and pastes the fingerprint printed by `plan.mjs`; the page refuses to send
anything unless it matches, and each step is then signed one by one in the founder's own browser wallet. Matching
`Verify*.s.sol` scripts re-check the deployed bytecode and every role on chain afterwards (for example
`VerifyOmegaPrivacy`: 77 / 77 checks pass on 4663).

## Products and availability (2026-12-18)

| Area | Live | Launching soon | Coming soon |
| --- | --- | --- | --- |
| Swaps | Omega swap contract over Uniswap v2/v3/v4 and Pons (0.30%, 0.10% stable↔stable); shielded swaps | | Mobile wallet swaps |
| Bridges | Canonical bridge deposits and withdrawals (0.10% Omega fee on withdrawals); Across from Robinhood Chain to Ethereum, Base, Arbitrum One, OP Mainnet, Polygon, Unichain, Linea, World Chain, Ink, zkSync Era, BNB Chain, Avalanche, HyperEVM and Monad (0.10% Omega fee); Relay (no Omega fee yet); private bridge-out | Relay fee contract; Ethereum-side fee contracts; Omega's own bridge (built and tested, not deployed) | |
| Vaults | Post-quantum vaults, device pairing, recovery, protected liquidity | | |
| Privacy | Privacy pools (ETH, USDG), Quantum Privacy Pools, private sends, stealth addresses (ERC-5564 / ERC-6538) | | |
| Wallets | Browser wallets (EIP-6963), WalletConnect in the web app, Omega Wallet in the web app | | Browser extension, mobile app |
| Economics | Governed fee table, FeeCollector, transparency explorer | 40/50/10 split, $LOCK buyback and burn, weekly locker rewards | $OMEGA token (launches on Pons) |
| Platform | Public API, indexer, relayer | Developer SDK on npm | |

Across carries ETH/WETH to chains with canonical WETH and USDG (arriving as native USDC) to chains with native USDC;
the app offers only the assets each destination accepts.

### Where fees go
Omega product fees are collected by the live `FeeCollector`. The designed split is **40% to buy HoodLock $LOCK and
burn it, 50% to wallets with $OMEGA locked on HoodLock (weekly, by amount and time locked), 10% to the team**
(`RevenueRouter`). The split and the $LOCK buyback and burn are **Live** since 19 Dec 2026: anyone can settle a fee
once it is an hour old. Weekly rewards for $OMEGA lockers are **Live**: the HoodLock eligibility contract (`0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05`) was
deployed on 19 Dec 2026, and each UTC week's results are published on chain with a 2-day check period before claims
open. Every step is visible on the transparency pages.

## Repository layout

```
apps/web          the web app (Vite + React)
apps/marketing    omegavault.tech
apps/docs         user and developer docs
apps/extension    browser extension (MV3), Coming soon
apps/mobile       iOS / Android app (Expo), Coming soon; standalone npm project
apps/ops          operations console (local only)
packages/domain   amounts, fees, maturity registry, shared models
packages/chain    chain clients, addresses, swap / bridge / privacy builders
packages/security transaction decoding and verification, token risk
packages/crypto   ML-DSA, key storage, note crypto
packages/tokens   token list and logo policy
packages/sdk      typed SDK (on npm as @omegavaultrh/*, with domain, crypto, chain, security, privacy)
packages/mcp      MCP server for AI agents (agent-tools: the same tools for agent frameworks)
packages/x402-seller  x402 paywall middleware for APIs paid per call
packages/design   design system
services/*        api, indexer, relayer (+ ASP), settlement, monitoring
examples/         runnable SDK examples against Robinhood Chain mainnet (read-only)
contracts/        Foundry: src, tests (unit, fuzz, invariant, fork), deploy plans, circuits
docs/             architecture, ADRs, runbooks, economics, privacy
```

Start with [`docs/architecture.md`](docs/architecture.md), the ADRs in [`docs/adr/`](docs/adr/) (post-quantum vault,
privacy pools, DEX, cross-chain), and
[`contracts/README.md`](contracts/README.md). Live addresses: [`contracts/deployments/4663/`](contracts/deployments/4663/).

## Build and test

Requirements: Node 26, pnpm 11, Foundry.

```sh
pnpm install
pnpm typecheck                   # every TypeScript package
pnpm test                        # vitest across packages, services and apps
pnpm test:mobile                 # apps/mobile (npm project)
pnpm test:contracts              # forge test
pnpm build:sdk                   # build the npm SDK packages; then node examples/<file>.mjs
node scripts/feature-matrix.mjs  # regenerate FEATURE_MATRIX.md from the registry
pnpm dev:web                     # web app on :3200
```

## Security

Please report vulnerabilities privately; see [`SECURITY.md`](SECURITY.md). Do not open public issues for security
problems.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## Licence

Copyright © 2026 OMEGA. All rights reserved, except where a file states its own licence: the Omega Solidity sources
carry an `SPDX-License-Identifier: MIT` header, the packages published as `@omegavaultrh/*` (`packages/domain`,
`crypto`, `chain`, `security`, `sdk`, `privacy`, `mcp`, `agent-tools` and `x402-seller`) are MIT with a LICENSE file
in each, and third-party code keeps its
original licence (the privacy circuits and the generated PLONK verifier and Poseidon code come from GPL-3.0 tooling,
circomlib and snarkjs; a few files derived from Uniswap are GPL-2.0-or-later).

## Disclaimer

Using Omega involves risk, including total loss of funds. Nothing here is financial advice. See the
[risk disclosures](apps/docs/content/legal/risk-disclosures.md).
