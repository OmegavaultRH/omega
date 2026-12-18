---
title: Quantum resistance explained
section: user
order: 10
summary: What post-quantum authorization protects, what stays classical, and why no system is safe against every future attack.
status: Live
---

# Quantum resistance explained

## The problem

Most blockchain wallets use ECDSA signatures. A large enough quantum computer could, in theory, derive a private
key from a public key. Such a computer does not exist today. Nobody knows when, or whether, one will.

## What OMEGA does

OMEGA vaults require an **ML-DSA** signature for vault actions. ML-DSA is a post-quantum signature scheme
standardized by NIST in **FIPS 204** (https://csrc.nist.gov/pubs/fips/204/final). It is designed to resist attacks
by both classical and quantum computers.

The vault contract checks the ML-DSA signature on chain. A classical (ECDSA) wallet key alone cannot authorize a
vault withdrawal, add a device, or start recovery.

## What PQ authorization protects

- Withdrawals and supported actions **from an OMEGA vault**.
- Device enrollment and revocation for that vault.
- Recovery of that vault (with a separate post-quantum recovery key).

## What stays classical

These parts are **not** quantum-resistant, and OMEGA cannot change them:

| Component | Why it is still classical |
| --- | --- |
| Robinhood Chain consensus and sequencer | Run by the chain, not OMEGA |
| Ethereum (where the chain settles) | Uses classical signatures |
| Bridges | Their contracts and validators use classical cryptography |
| Token contracts (for example USDG, WETH) | Their own admin keys and logic are classical |
| Your ordinary wallet | ECDSA. Deposits into a vault are signed classically |
| Privacy pool proofs (PLONK on BN254) | Pairing-based. Not quantum-resistant |
| Existing HoodLock locks | Not changed by OMEGA |

So: a vault's **authorization** is post-quantum. The vault's **environment** is not.

## About "quantum privacy pools"

Adding a post-quantum signature to a privacy pool protects **who can spend** a note. It does not make the
zero-knowledge proof, the encryption or the hidden link quantum-resistant. OMEGA names that feature by what it
actually does. See `docs/quantum-privacy-pools.md` and `docs/pq-feasibility-report.md`.

## Words we will not use

We never claim anything is safe against every future quantum attack. No system is safe against unknown future
attacks.

:::details Technical detail
- Parameter set: ML-DSA-65. Public key 1952 bytes, signature 3309 bytes (FIPS 204).
- On-chain verification runs in a Solidity contract (`MLDSA65Verifier`), about 7.2M gas per signature check. A Rust
  version for Arbitrum Stylus (built on the `fips204` crate) is also built, but new Stylus activations are paused on
  Robinhood Chain, so the Solidity verifier is the one that launches.
- The verifier uses pure ML-DSA with a fixed OMEGA context string (`OMEGA/PQVAULT/v1`), so signatures cannot be
  replayed into another protocol. Wrong lengths return `false` and never revert.
- Client: `@noble/post-quantum`.
- The signed payload binds chain id, vault, version, nonce, action, asset, amount, recipient, target, calldata
  hash, max fee and expiry.
- Gas measurements and design rationale: `docs/pq-feasibility-report.md`.
:::
