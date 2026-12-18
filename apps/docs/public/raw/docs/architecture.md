# OMEGA architecture

## Principles

1. **Signing authority never leaves the client.** External wallets (EIP-1193/6963) sign deposits and ordinary
   transactions; Omega vault device keys (ML-DSA) live encrypted on the device and sign vault actions locally.
   No server, relayer, keeper or admin can move user funds.
2. **The backend is a data service, not a custodian.** API, indexer and settlement read chain data, compute
   public aggregates and propose reward roots. Everything they publish is reproducible from chain data.
3. **Modules fail independently.** Vaults, privacy pools, fee accounting and HoodLock are separate contracts with
   separate authority. A bug in one does not grant authority over another. HoodLock contracts are never modified.
4. **One domain model everywhere.** `@omega/domain` (amounts, lifecycle, quotes, maturity registry, errors) and
   `@omega/design` (tokens, Core) are shared by web, extension and mobile; behaviour cannot drift between surfaces.

## Layout

```
apps/marketing   cinematic public site + Privacy Lab (demo-only, no signing)
apps/web         super app (Overview, Vaults, Privacy, Swap, Bridge, Liquidity, Security, Rewards,
                 Transparency, Activity, Settings, Help)
apps/extension   MV3: popup, side panel, full-page dashboard, service worker, narrow content script
apps/mobile      Expo / React Native (standalone npm project, consumes packages/* via Metro)
apps/docs        user + developer docs, legal drafts
apps/ops         operational console (separate auth, read-only + documented scoped actions)
services/api         public aggregate API (OpenAPI), no wallet auth for public data
services/indexer     HoodLock + Omega contract events → SQLite (node:sqlite), reorg-safe
services/settlement  epoch computation, Merkle roots, reconciliation, buyback planning (never signs)
services/relayer     scoped privacy-pool relay jobs and ASP (live at relay.omegavault.tech since 2026-12-17)
services/monitoring  health probes, lag, discrepancies → ops console
packages/domain   amounts, fee split, tx lifecycle, quotes, accounts, maturity registry, errors, missions
packages/chain    chain registry, providers, EIP-6963, HoodLock adapter, Uniswap quote adapter, bridge adapter
packages/crypto   ML-DSA, key container, auth payload, pairing, backup verification, redaction
packages/security tx decoding, findings, allowance scan, revoke builder
packages/design   tokens, Core instrument, components
packages/sdk      typed facade + examples
contracts/        economics, fees, vault + Solidity ML-DSA-65 verifier, privacy, dex (Foundry) · stylus/ (Rust verifier, on hold) · circuits/
```

## Trust boundaries

```mermaid
flowchart LR
  subgraph Device[User device — trusted for its own keys]
    UI[Extension pages / app UI]
    KC[(Encrypted key container)]
    UI --- KC
  end
  subgraph Untrusted[Untrusted]
    Page[Web pages / dApps]
    CS[Content script — no key access]
    Page --> CS
  end
  CS -- validated messages --> SW[Service worker]
  SW --> UI
  UI -- EIP-1193 --> W[External wallet]
  UI -- read RPC --> RPC[(RPC providers)]
  UI -- public data --> API[Omega API]
  API --> IDX[Indexer] --> RPC
  SET[Settlement] --> IDX
  W -- signed tx --> Chain[(Robinhood Chain)]
  UI -- PQ-signed vault tx via wallet/relayer --> Chain
```

RPC providers, the API and relayers can observe IP addresses, queried addresses and timing. This is documented to
users; Omega does not claim to hide anyone's network identity.

## Sequences

### Connect wallet
Browser wallets are found through EIP-6963 (below). In the web app a phone wallet can also connect by QR code
through WalletConnect (Reown, live since 18 Dec 2026); Robinhood Chain reads stay pinned to the official RPC either
way (`apps/web/src/wallet/walletConnect.ts`). The mobile app is Coming soon.

```mermaid
sequenceDiagram
  participant U as User
  participant App
  participant W as Wallet (EIP-6963)
  App->>App: discover providers (announce events), never replace window.ethereum
  U->>App: choose provider
  App->>W: eth_requestAccounts
  W-->>App: accounts
  App->>W: eth_chainId
  alt chain unsupported
    App-->>U: Unsupported network state + switch option
  end
  W-->>App: accountsChanged / chainChanged
  App->>App: invalidate quotes, drafts in review, cached balances
```

### Vault authorization (PQ)
```mermaid
sequenceDiagram
  participant U as User
  participant App
  participant K as Key container
  participant W as External wallet (gas payer)
  participant V as OmegaVault
  participant P as ML-DSA-65 verifier (Solidity, ~7.2M gas)
  U->>App: withdraw 1.0 USDG to 0xabc
  App->>App: build canonical AuthPayload(chainId, vault, version, nonce, action, asset, amount, recipient, target, calldataHash, maxFee, expiry)
  App-->>U: review screen (exact fields)
  U->>K: unlock (passphrase / OS auth)
  K-->>App: ML-DSA signature over payload digest
  App->>W: send vault.execute(payload, deviceKeyId, sig)
  V->>P: staticcall verify(pk, digest, sig)
  P-->>V: true
  V->>V: nonce++, transfer
  App->>App: confirming → finalized only after finality probe
```
A compromised classical wallet can pay gas or deposit, but cannot produce the ML-DSA signature.

### Recovery
```mermaid
sequenceDiagram
  participant U as User
  participant R as Recovery key (offline, PQ)
  participant V as OmegaVault
  participant D as Any active device
  U->>R: sign initiateRecovery(newDeviceKey)
  R->>V: initiateRecovery → timelock starts
  V-->>D: RecoveryInitiated event (all devices alert)
  alt legitimate
    Note over V: after timelock: finalizeRecovery enrolls new device
  else attack
    D->>V: cancelRecovery (PQ-signed)
  end
```

### Device pairing (QR)
Existing device shows a QR containing: version, chainId, vault, single-use pairing session id, random challenge,
expiry (5 minutes) and a short fingerprint of its own key. New device generates its own ML-DSA key pair locally and
answers with its public key plus a proof of possession bound to the challenge; both screens display the same 6-digit
code; existing device signs the `ENROLL_DEVICE` vault action with ML-DSA. No secret ever enters the QR. Expired /
replayed sessions rejected (`packages/crypto/src/pairing.ts`).

### Privacy transfer
```mermaid
sequenceDiagram
  participant A as Sender app
  participant Pool as OmegaPrivacyPool
  participant Rel as Relayer (optional)
  A->>A: create note (value, label, nullifier, secret) locally
  A->>Pool: deposit(asset, value, precommitment) — PUBLIC: depositor, asset, amount, time
  A->>A: scan tree, build Merkle proof, PLONK proof with context(recipient, relayer, fee, chainId, pool)
  A->>Rel: proof + public signals (no secrets)
  Rel->>Pool: withdraw(proof) — PUBLIC: recipient, amount, relayer, fee, time
  Pool->>Pool: verify proof, root known, nullifier unspent → mark spent
```

### Swap
draft → validating → quoted (QuoterV2 eth_call, expiry) → review (min received, impact, fees: provider / network /
Omega) → authorizing (exact-amount approval if needed, separate review) → submitted → confirming → finalized.
Material quote change → back to review. Swaps go through the Omega swap contract (OmegaSwapRouter, live since
16 Dec 2026: Uniswap v2/v3/v4 and Pons, up to two steps). It takes the fee from the fee table (0.30%, 0.10% between
stablecoins) inside the swap, in ETH or USDG, and sends it to the payments fee sink, which anyone can flush into the
FeeCollector.

### Bridge (canonical)
source_submitted (L2 withdrawal via ArbSys / L1 deposit via Inbox) → source_finalized → relaying (retryable ticket
or the challenge period, about 6.4 days on mainnet) → destination_submitted (claim on L1 Outbox / auto-redeem on L2) → destination_finalized; or
refunded / claim_required / unknown. Job ids and both chains' tx hashes persist locally.

### Fee collection → split
Applies only to Omega product fees. The FeeCollector, the RevenueRouter split and the $LOCK buyback and burn are live on Robinhood Chain (the
buyback add-on was bound on 19 Dec 2026). The weekly rewards below are live: the reward distributor receives the 50%
share and the HoodLock eligibility adapter (`0x7BEF…CA05`) was deployed on 19 Dec 2026.

```mermaid
sequenceDiagram
  participant Svc as Service adapter
  participant FC as FeeCollector
  participant RR as RevenueRouter
  participant BR as BuybackReserve (40%)
  participant RD as RewardDistributor (50%)
  participant TL as TeamTreasuryLedger (10%)
  Svc->>FC: collect(product, receiptId, asset, amount)
  FC->>FC: record Receipt(Received), reject duplicates / FoT tokens
  RR->>FC: settle(receiptIds)
  RR->>BR: 4000 bps
  RR->>RD: 5000 bps
  RR->>TL: 1000 bps
  RR->>RR: dust carried per asset (never lost)
```

### Weekly distribution
Live since 19 Dec 2026; `$OMEGA` is `0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4` (Pons v3). Indexer reconstructs every HoodLock lock of `$OMEGA` from events → settlement computes time-weighted eligible
balance per owner per UTC epoch → reproducible snapshot JSON + Merkle root → RootPublisher proposes root →
challenge window → claims open (pull). Zero eligible weight → allocation retained pending policy. All inputs and
code are published so anyone can recompute the root.
