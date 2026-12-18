# ADR-001 — Post-quantum authorization for OMEGA vaults

- Status: **Accepted and live** (2026-12-15): the pure-Solidity route of §8 is deployed on Robinhood Chain 4663
  (`MLDSA65Verifier`, vault factory; `contracts/deployments/4663/omega.json`). Quantum-resistant vaults are Live.
  The Stylus route stays on hold while activations are paused. Sections below keep the 2026-12-14 decision text.
- Date: 2026-12-14
- Scope: signature scheme, on-chain verification route, authorization model of `OmegaVault`
- Related: `docs/key-lifecycle.md`, `docs/pq-feasibility-report.md`
- Wording rule: this document never claims the vault is safe against every quantum attack. The goal is that **vault
  authorization** does not rely on a primitive that a cryptographically relevant quantum computer
  (CRQC) is known to break. Everything around the vault (chain, bridge, tokens, sequencer, user
  devices) keeps its own assumptions; see section 7.

## 1. Context

OMEGA vaults hold user assets on Robinhood Chain (Arbitrum Orbit; mainnet 4663, testnet 46630).
Ordinary accounts there are secp256k1 ECDSA, which Shor's algorithm breaks once a CRQC exists, and
whose public key is exposed by the first signed transaction. The master prompt (section 10) asks for
a vault whose spending and device-enrollment authority uses a NIST-standardized post-quantum
signature, with no weaker classical path.

Facts measured on 2026-12-14 with read-only RPC (commands in `docs/pq-feasibility-report.md`):

| Item | Robinhood mainnet 4663 | Robinhood testnet 46630 |
| --- | --- | --- |
| `ArbSys.arbOSVersion()` | 116 | 116 |
| `ArbWasm.stylusVersion()` | 3 | 3 |
| `ArbWasm.activationGas()` | **2^64 − 1** | **2^64 − 1** |
| `cargo stylus check` (read-only activation estimate) | **fails: "Stylus activations appear to be paused"** | **same** |
| `ArbWasm.inkPrice()` | 10000 ink/gas | 10000 |
| `ArbWasm.pageLimit / freePages / pageGas` | 128 / 2 / 1000 | 128 / 2 / 1000 |
| Per-transaction gas limit (`ArbGasInfo.getGasAccountingParams`) | 32,000,000 | 32,000,000 |
| L1 calldata price (`getPricesInWei().perL1CalldataByte`) | 0 wei | 0 wei |
| L2 gas price | ~0.02 gwei | ~0.01 gwei |

The same `activationGas() = 2^64 − 1` and the same failed activation simulation were observed on
Arbitrum One (`arb1.arbitrum.io`), and an `eth_call` simulation of `ArbWasm.activateProgram` also
reverted for a 63-byte minimal control program. We cannot tell from outside whether this is a
deliberate, temporary pause. **Today no new Stylus program can be activated on Robinhood Chain.**
Already-activated programs would keep running until expiry (`expiryDays() = 365`).

## 2. Signature candidates

Sizes from FIPS 204 Table 2 / FIPS 205 Table 2 / Falcon round-3 specification. "Verify cost" rows
marked *measured* were run in this repository; rows marked *reported (unverified)* come from public
READMEs and were not reproduced here.

| Scheme | Status | NIST cat. | Public key | Signature | Verify cost on EVM/Stylus | Implementations we can use |
| --- | --- | --- | --- | --- | --- | --- |
| ML-DSA-44 | FIPS 204 (final, Aug 2024) | 2 | 1,312 B | 2,420 B | Solidity: ZKNox 8.1M gas (main) / 735k exec + 309k calldata gas (experimental branch) — *reported, unverified* | fips204 0.5.0, RustCrypto ml-dsa 0.1.2, noble 0.8.0 |
| **ML-DSA-65** | FIPS 204 (final) | 3 | **1,952 B** | **3,309 B** | **Stylus (this repo): ~88.3k gas of wasm opcodes — *measured locally with the nitro ink table, not on chain*;** Solidity: ZKNox 886k exec + 538k calldata gas (experimental branch) — *reported, unverified* | same |
| ML-DSA-87 | FIPS 204 (final) | 5 | 2,592 B | 4,627 B | Solidity: ZKNox 1.24M exec + 934k calldata gas (experimental) — *reported, unverified* | same |
| SLH-DSA-SHA2-128s | FIPS 205 (final) | 1 | 32 B | 7,856 B | No EVM verifier known to us; thousands of hash calls per verify (hundreds of k to millions of gas, *estimate*) | noble 0.8.0 |
| SLH-DSA-SHAKE-128f | FIPS 205 | 1 | 32 B | 17,088 B | Larger signature, more hashing | noble |
| SLH-DSA-*-192s/256s | FIPS 205 | 3/5 | 48/64 B | 16,224 / 29,792 B | — | noble |
| Falcon-512 (FN-DSA) | **FIPS 206 still draft** | 1 | 897 B | ~666 B (variable) | Solidity: ZKNox 340k exec (experimental) / 3.8M (main) — *reported, unverified* | noble 0.8.0 has `falcon`; signing needs floating point / careful constant-time code |
| Falcon-1024 | FIPS 206 draft | 5 | 1,793 B | ~1,280 B | 645k exec (experimental) — *reported, unverified* | — |

Calldata on Robinhood Chain: an Arbitrum chain charges L2 gas for calldata (EVM 16 gas per
non-zero byte) **plus** an L1/parent-chain data fee (`perL1CalldataByte`), which reads **0** on both
chains today. That fee can be changed by the chain owner, so the design must not depend on it
staying 0. Per ML-DSA-65 authorization the vault receives 1,952 + 3,309 = 5,261 B of key and
signature (~84k L2 calldata gas, almost all non-zero bytes), plus the ABI-encoded action.

### Why ML-DSA-65

- Standardized (FIPS 204 final). FN-DSA/Falcon is not final; its signer needs floating-point
  Gaussian sampling, which is hard to make constant-time on phones and browsers.
- SLH-DSA has tiny keys but 8–30 KB signatures and much higher verification hashing cost; it is a
  good *recovery-key* candidate for a future version (conservative hash-only assumption), but not
  the default for every action.
- ML-DSA-65 (category 3) gives margin over ML-DSA-44 at moderate size cost; ML-DSA-87 adds ~1.9 KB
  per action. CNSA 2.0 asks for ML-DSA-87; we note it as a possible parameter upgrade, which in
  this design means a new verifier + a new vault (section 6).
- Three independent implementations exist that we can cross-test (fips204, noble, RustCrypto), and
  we did: keygen and deterministic signatures are byte-identical between fips204 and noble.

## 3. On-chain verification options

### (a) Pure Solidity ML-DSA (ZKNox ETHDILITHIUM and others)

- ZKNox README (fetched 2026-12-14) states: "experimental work, not audited: DO NOT USE IN
  PRODUCTION". Main branch reports 8.1M gas (NIST ML-DSA-44) / 4.9M (ETH-friendly variant); an
  experimental `perf/dot-kernels` branch reports 885,906 execution gas + 538,132 calldata gas for
  ML-DSA-65 with **an expanded public key passed in calldata** and an external Keccak-f[1600]
  helper contract bound by code hash. Fireblocks `evm-ml-dsa-verifier` is cited at 1.22M for
  ML-DSA-44. **We did not reproduce any of these numbers.**
- The "ETHDilithium" variant swaps SHAKE for Keccak-based hashing: that is **not FIPS 204** and
  signatures from standard libraries (noble, fips204) would not verify. We reject non-standard
  variants for user keys.
- Fits the 32M per-tx limit. Works today on Robinhood Chain (plain EVM). Large expanded keys raise
  calldata. No published review.

### (b) Stylus (Rust → wasm) ML-DSA verifier — **built in this repo**

- `contracts/stylus/mldsa-verifier`, wrapping `fips204 = 0.5.0` (integritychain; MIT OR
  Apache-2.0; `no_std`, no heap, no `unsafe`; its README makes **no independent-audit claim**; it
  runs NIST ACVP and Wycheproof vectors in its own suite). Alternative: RustCrypto `ml-dsa 0.1.2`
  (Apache-2.0 OR MIT), whose README says "has never been independently audited! USE AT YOUR OWN
  RISK". Both were available in the local cargo cache; we chose fips204 for no-alloc, smaller
  dependency tree (sha3, rand_core, zeroize) and stack-only operation.
- Measured: wasm 39,963 B, **brotli-compressed contract 14,465 B (< 24 KB limit)**, ~5.74M wasm
  ops ≈ **88.3k gas of opcode ink per verify** (nitro `pricing_v1` applied by our instrumenter;
  excludes program init, memory and host-I/O; the full estimate is in the feasibility report).
  Stack need measured between 120 and 128 KiB; we link with 192 KiB (4 wasm pages total).
- Standard FIPS 204 encoding: plain 1,952-byte keys, interoperable with phone/browser signers.
- **Blocked today:** activation is not possible on Robinhood Chain (section 1). Also needs a
  keep-alive plan (programs expire after `expiryDays`; re-activation requires activations to work).

### (c) Precompile

No ML-DSA precompile exists on Robinhood Chain. Proposals exist in the Ethereum community (e.g.
an EIP draft for ML-DSA/Falcon verification precompiles), none deployed here. We probed by
behaviour, not by name: see feasibility report. A chain-level precompile would be the cheapest and
most reviewable route, but it is outside OMEGA's control.

### (d) Hybrid ECDSA + PQ

- **AND-hybrid** (both an ECDSA and an ML-DSA signature required) never weakens PQ security and
  protects against an ML-DSA implementation bug. Cost: one more key per device, more UX surface.
- **OR-hybrid** (either suffices) reduces security to ECDSA. **Forbidden.**
- In this design the classical wallet is only a *transaction submitter / gas payer / deposit
  source*. It has no authority. We do not add an ECDSA factor in v1; the vault's authorization is
  PQ-only. An AND-hybrid can be added later as a new vault version without changing this rule.

### Classical proof-compression wrappers

Verifying ML-DSA inside a SNARK and posting a Groth16/PLONK-over-BN254 proof would make
verification cheap, but **the wrapper is then the security boundary**: pairing-based SNARKs rely on
discrete-log assumptions that a CRQC breaks, so a forged proof would authorize any action. Any such
wrapper converts the vault back to classical security. Hash-based STARKs keep plausible PQ
security but are large to verify on chain. We do not use classical wrappers.

## 4. Decision

1. **Scheme:** ML-DSA-65, pure (non-prehash) FIPS 204 `ML-DSA.Sign/Verify` with context string
   `ctx = "OMEGA/PQVAULT/v1"` over a 32-byte EIP-712-style digest.
2. **Verifier interface:** `IPQVerifier.verify(bytes pubkey, bytes message, bytes signature) →
   bool`. The vault binds the verifier address immutably at creation.
3. **Verification route (preferred):** Stylus `mldsa-verifier` (option b) behind the Solidity
   adapter `StylusMLDSAVerifier` (strict lengths, strict 32-byte boolean return, reverts if the
   program is missing/unactivated).
4. **Status of the route:** **Blocked** until Robinhood Chain permits Stylus activation (or exposes
   a precompile). Second candidate: a pure-Solidity ML-DSA-65 verifier (option a) behind the same
   interface, only after it passes our ACVP/noble vectors and an independent review. **No
   classical-only fallback.** If neither route is available and reviewed, the vault is not deployed.
   (2026-12-15: option (a) was deployed; see §8.)
5. **Authorization model:** PQ-only. Every value-moving or authority-changing action needs a valid
   ML-DSA-65 signature from an active device key (or, for recovery, the separate recovery key plus
   a timelock). The creator EOA, the factory and any relayer have no authority.
6. **Contracts are immutable:** no proxy, no `delegatecall`, no admin, no pause, no upgrade hook.

## 5. Authorization payload (summary — exact layout in `docs/key-lifecycle.md`)

`digest = keccak256(0x19 0x01 ‖ domainSeparator ‖ keccak256(abi.encode(ACTION_TYPEHASH, action)))`
with domain `EIP712Domain(name="OMEGA PQ Vault", version="1", chainId, verifyingContract=vault)` and
`OmegaVaultAction(uint8 actionType, bytes32 deviceKeyHash, address asset, uint256 amount, address
recipient, address target, bytes32 dataHash, bytes32 extra, uint256 maxFee, address feeRecipient,
uint256 nonce, uint64 expiry)`. Binds chain id, vault, version/domain, signer key, nonce, action,
asset, amount, recipient, target, calldata hash, fee cap and fee recipient, expiry. Unused fields
must be zero (canonical form). The ML-DSA message is the 32-byte digest. Keccak-256 remains the
binding hash: quantum collision search on a 256-bit hash is bounded by ~2^85 (BHT) and preimage by
~2^128 (Grover) operations, both far beyond projected capabilities.

Signature malleability does not matter for replay because the vault uses a strictly sequential
nonce consumed before the verifier call; ML-DSA is also designed for strong unforgeability.

## 6. Agility, migration and failure modes

- **Verifier bug** (accepts a forgery): every vault bound to it is exposed. Mitigation: two
  independent implementations cross-tested, ACVP + negative vectors, independent review before
  launch, per-vault verifier immutability (no silent swap), user-driven migration: sign a TRANSFER
  of all assets to a new vault bound to a fixed verifier. There is no admin who can swap verifiers
  — that would be a seizure path.
- **Verifier unavailable** (Stylus program expired or activation paused, or a chain upgrade
  changes Stylus): actions revert; **funds are frozen, not lost**, until the program is
  re-activated. Because activation is paused today, this is a launch blocker, and a keep-alive
  policy (`ArbWasm.codehashKeepalive`) must exist before any deployment.
- **Frozen chain / sequencer down:** the vault can't do anything the chain can't. Arbitrum's
  delayed-inbox force-inclusion path depends on Robinhood Chain's configuration (unverified).
- **Token deprecation / migration:** the vault holds whatever the token contract says; token
  upgrades, freezes or blacklists are the token issuer's power and are outside vault control.
  Migration means a PQ-authorized TRANSFER or an allowlisted EXECUTE.
- **Parameter upgrade** (ML-DSA-87, SLH-DSA recovery): new vault version + user migration.

## 7. Residual classical risk (not covered by this ADR)

Robinhood Chain consensus/sequencer keys, the parent-chain settlement and its fraud-proof system,
bridges, token contracts (owner keys, upgrade proxies), RPC providers, the gas-paying EOA (its key
can be stolen but it cannot authorize vault actions), the user's device OS and secure storage,
and the OMEGA clients that build payloads. A CRQC that breaks ECDSA could still freeze or censor
transactions, steal bridged assets at the bridge, or upgrade a token. The vault narrows **who can
authorize spending from it**; it does not make the chain post-quantum.

## 8. Consequences

- Each action carries ~5.3 KB of key + signature. Expect roughly 350k–380k total gas per native
  TRANSFER with the Stylus route (estimate assembled in `docs/pq-feasibility-report.md` §4; not
  measured on chain) versus roughly 1.6M+ with today's best *reported* Solidity ML-DSA-65 verifier.
- Device enrollment and vault creation run 2 ML-DSA verifications (authorization + proof of
  possession of the new key).
- Launch gates: Stylus activation available (or alternative reviewed verifier), on-chain gas
  measurement on testnet, independent security review of verifier + vault + client signer, keep-
  alive policy, explicit launch approval. None are met today.

## 9. Pure-Solidity verifier (Stylus activation paused)

Added 2026-12-14. Option (a) now has an in-repo implementation: `contracts/src/vault/MLDSA65Verifier.sol`
plus `contracts/src/vault/mldsa/`. It is a drop-in `IPQVerifier` with the same selector, lengths, ctx and
1,024-byte message bound as the Stylus program. It returns false on any malformed input and never
reverts except out-of-gas. It implements standard FIPS 204 ML-DSA-65 verification on standard
1,952-byte keys, so signatures from noble, fips204 and other conforming signers verify. It is not
the Keccak-substituted "ETHDilithium" variant.

- **Status: own implementation; deployed on Robinhood Chain 4663 on 2026-12-15.** It covers vault authorization
  only; §7's residual classical risks are unchanged.
- **Measured (Foundry):**
  - 7,176,700 gas per valid verify (32-byte digest);
  - 7,447,538 execution gas for a native `OmegaVault.transfer` through the real verifier;
  - calldata 5,508 B for the verify call and 5,860 B for the transfer;
  - runtime size 12,208 B (< 24,576).
- **Cost at 0.02 gwei:**
  - about 1.44 × 10⁻⁴ ETH per verify;
  - about 1.5 × 10⁻⁴ ETH per native TRANSFER;
  - vault creation (2 verifies + deploy, about 17.4M gas, estimated) about 3.5 × 10⁻⁴ ETH.
  - Every action fits the 32M per-tx cap. The L1 data fee is 0 today and could change.
- **Evidence:**
  - NIST ACVP ML-DSA-65 sigVer (pure) 15/15, through a test harness with arbitrary ctx;
  - noble 0.8.0 vectors 29/29 (24 negatives) plus 4 deterministic keys;
  - SHAKE128/256 vs hashlib 26/26;
  - strict hint-decoding negatives, all 384 c̃ bit flips, and fuzzing;
  - an end-to-end vault withdraw authorized by a real ML-DSA-65 signature.
  - Details: `docs/pq-feasibility-report.md` §8.
- **Effect on the decision (§4):** the Stylus program stays preferred: about 88k gas of opcode ink
  (estimate) against about 7.2M here. While activation is paused, this verifier is the only route that runs on
  Robinhood Chain. Using it for real funds still requires the same launch gates: independent review
  of this verifier (and ideally differential testing against fips204/noble), on-chain gas measurement,
  and explicit approval. A vault binds its verifier immutably. Moving from this verifier to a Stylus or
  precompile verifier later therefore means user-signed migration to a new vault (§6), not an admin swap.
- **Gas gap:** the ~1–2M hoped for is not reached. ExpandA (30 SHAKE128 streams) and H(pk) on every call
  dominate. Sub-1M figures reported elsewhere rely on a non-standard pre-expanded key in calldata.
