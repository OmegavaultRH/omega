---
title: Known limitations
section: developers
order: 8
summary: What OMEGA cannot do today, and what it will never claim to do.
status: Live
---

# Known limitations

## Current state

- **Omega's core contracts are live on Robinhood Chain** (since 15 Dec 2026): vaults (with recovery, device linking and
  protected liquidity), the swap contract and the fee table. The 40/50/10 split contracts are deployed; fees collect
  now. Omega product fees are charged and collected on chain; the 40/50/10 split starts when the `$LOCK` buyback is
  connected (Launching soon).
- **Privacy pools are live** (since 17 Dec 2026): ETH and USDG privacy pools and Quantum Privacy Pools, private sends and
  private bridge-out, with the OMEGA relayer hosted at `relay.omegavault.tech`. Shielded swaps are live;
  group swaps are deployed but not offered on Robinhood Chain (only one token pool).
- Weekly rewards, the `$LOCK` buyback and Omega's own bridge are not open yet. The website, web app, docs, public API,
  indexer and relayer are hosted. The browser extension is coming soon (in review for
  the Chrome Web Store, no download offered); the web app has a built-in wallet today.
- **`$OMEGA` launches on Pons.** The official address is published only on
  [omegavault.tech/token](https://omegavault.tech/token); until it appears there, no `$OMEGA` exists. Weekly rewards
  start once the rewards plan is signed.
- **`$LOCK` buyback and burn is not connected yet (Launching soon).** `$LOCK` (`0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94`)
  and its Uniswap v3 LOCK/WETH 1% pool (`0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2`) are known; buyback and burn start
  when the buyback is connected.
- **Swaps run through the Omega swap contract** on Uniswap v2/v3/v4 and Pons pools; a new venue waits a public 2-day
  period. **Bridges use the canonical bridge, Across and Relay.** Across goes from Robinhood Chain to 14 destinations (see [Bridges](../user/bridges.md)). Relay transfers from Robinhood Chain carry a 0.10% Omega fee (Omega Relay contract, live 18 Dec 2026). Deposits from Ethereum carry a 0.10% Omega fee through the Ethereum-side fee contracts (live 18 Dec 2026), except USDC over Across. Chainlink CCIP is not integrated; Stargate is not deployed for Robinhood Chain.
- **WalletConnect** is live in the web app only (18 Dec 2026); the connected wallet must accept Robinhood Chain (4663). It is not in the phone app, which is coming soon.
- **Mobile app** is coming soon: built and tested, not in the app stores yet.

## By design

- **Wallet balances are not protected.** Only vault assets are.
- **Classical layers remain classical.** Chain consensus, Ethereum, bridges, token contracts, ordinary wallets and
  PLONK proofs are not quantum-resistant. OMEGA never claims to be safe against every future quantum attack.
- **No identity hiding.** Privacy pools can hide a deposit–withdrawal link, within pool-size, amount and timing limits.
  Deposits and withdrawals are public. Network metadata is visible to RPC providers, relayers and the API.
- **Shielded swaps and private bridge-out give unlinkability, not hidden amounts.** They spend a privacy-pool note so
  no public account of yours appears; tokens, amounts and timing stay public. There is no private order routing and no
  bridge route that is private on both sides.
- **Screening is not a guarantee.** False positives and negatives occur. "No known risk found" is not "safe".
  OMEGA cannot block signatures made in other wallets or on other sites. No external threat feed is connected yet.
- **Lost keys are lost.** If every device and the recovery key are lost, the vault cannot be recovered by anyone.
- **Reward roots are centrally computed.** They are reproducible and challengeable, not trustless.
- **"Protected liquidity"** means vault-authorized withdrawal only. It does not prevent impermanent loss, price loss or
  DEX bugs.

## Cryptography

- ML-DSA-65 on chain uses a Solidity verifier (`MLDSA65Verifier`); the client uses `@noble/post-quantum`. A Rust
  Stylus verifier (`fips204` crate) is built but waits, because new Stylus activations are paused on Robinhood Chain.
- Privacy proofs use PLONK with the public Hermez Powers of Tau (a universal setup): there is no project-specific setup secret.
- One on-chain ML-DSA-65 verification costs about 7.2M gas. See `docs/pq-feasibility-report.md`.

## Data

- Public RPC endpoints are rate-limited. Freshness can lag; every view shows its block and time.
- HoodLock has no historical-balance API. Eligibility is reconstructed from events and depends on a correct, complete
  event index.
