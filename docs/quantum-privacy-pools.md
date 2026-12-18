> Update 2026-12-16: the pools now use PLONK (KZG commitments on BN254) instead of Groth16. Where this document says
> Groth16, the analysis applies to PLONK the same way: Q recovers τ from the public Powers of Tau and can forge KZG
> openings. Groth16 is kept below only as the history of this analysis.

# Quantum Privacy Pools — analysis and the "post-quantum spend authorization" variant

Status: 2026-12-14, privacy protocol track; updated 2026-12-17. `QuantumAuthPrivacyPool` is deployed on Robinhood
Chain 4663 for ETH (`0x869C2c254A8A17535f39803ebe7D045515189A6b`) and USDG (`0x660736bdc4AcEB5DB0681280237D42870cF24e7C`)
since 2026-12-17, using the live `MLDSA65Verifier` (it was first tested with a **test-only mock** PQ verifier). This document does not claim the pool as a whole resists a quantum attacker (§3 says what it does and does not protect). The
correct name for what exists is:

> **Privacy Pool with post-quantum spend authorization (PQ-SA)**: a classical privacy pool where every spend also
> needs an ML-DSA signature. Proof soundness, note encryption and the settlement chain remain classical.

## 1. Threat model for this document

- **Adversary Q** has a cryptographically relevant quantum computer: Shor for discrete logs and factoring, Grover for
  generic search. It can see all past and future chain data and any ciphertexts it harvested earlier.
- We ask, per component: does Q break **funds safety** (theft, inflation), **privacy** (linking deposits to
  withdrawals, reading notes), or **authorization** (spending someone else's note)?

## 2. Component-by-component analysis

| Component | Primitive | Against Q | Consequence |
| --- | --- | --- | --- |
| Note commitment `Poseidon(value, label, Poseidon(nullifier, secret[, authKeyHash]))` | Poseidon sponge over BN254 Fr (~254-bit) | Only generic quantum attacks are known: Grover gives a square-root speedup on preimages (≈127-bit for a 254-bit field), and quantum collision search (BHT, ~2^(n/3)) needs impractical quantum memory. Poseidon is **not proven** PQ: this is "PQ-ish" — no known quantum structural attack, a young design, and a field-specific algebraic structure. | Hiding comes from the full-entropy `secret`. Q is not known to break commitment hiding or binding. |
| Nullifier hash `Poseidon(nullifier)` | Poseidon | As above | Q cannot link a nullifier hash to a commitment without the preimage. |
| Merkle trees | Poseidon(2) | As above | Same |
| Label / scope / context | keccak256 mod r | Generic only (Grover); 256-bit output | Fine |
| **Proof system: Groth16 on BN254 (PLONK-KZG since 2026-12-16, same conclusion)** | Pairing-based SNARK. Knowledge soundness rests on q-type / knowledge assumptions in pairing groups; the SRS contains `[τ^i]G1`, `[τ^i]G2`, `α`, `β`, `γ`, `δ` multiples. | **Broken by Shor.** Q computes discrete logs from the public SRS and recovers the toxic waste (τ, α, β, δ …). That makes the trapdoor public. BN254 is also below 128-bit **classically** (~100–110 bits after exTNFS). | **Soundness fails: Q can forge proofs for false statements**, e.g. withdraw any amount with a fresh nullifier hash. That drains the pool. |
| Groth16 **zero-knowledge** | Perfect ZK: for any valid statement, honest proofs are distributed identically to simulated proofs. | **Holds even against unbounded adversaries.** A proof carries no information about the witness beyond the statement. | Proofs **already published** do not leak note secrets or the deposit↔withdrawal link to Q, even when harvested. Privacy against Q then rests on the commitments and nullifier hashes (Poseidon) and on metadata, not on the proof. Caveat: this is about the proof transcripts. Soundness failure (above) is about theft, not about deanonymising past users. |
| Note encryption (needed only for in-pool transfers or encrypted backups) | ECDH (X25519 / secp256k1 / Baby Jubjub) + AEAD | **Broken by Shor.** Harvest-now-decrypt-later. | Any note ever encrypted to an ECDH key becomes readable: values, recipients, nullifiers. That is retroactive deanonymisation. Mitigation: hybrid X25519 + **ML-KEM-768** (FIPS 203) KEM + XChaCha20-Poly1305 (`docs/privacy-notes.md`). |
| Viewing / disclosure keys | Seed-derived via HKDF / hash | Hash-based, fine | Fine, provided they are never wrapped by ECDH alone. |
| Depositor ragequit authority (classic pool) | `msg.sender` = ECDSA secp256k1 account | **Broken by Shor** once the account's public key is revealed (any sent tx). | Classic pool: Q with the note secrets could ragequit. The PQ-SA pool also requires an ML-DSA signature (§3). |
| ASP postman, relayer, fee sink accounts | ECDSA | Broken | Q can publish a bad ASP root (censorship, or admitting labels). That causes no theft by itself, but combined with forged proofs the point is moot. |
| Settlement chain: user transactions, sequencer, parent-chain posting, bridges | ECDSA / BLS / chain-specific | Broken | Outside Omega's control. Q can take over EOAs with exposed public keys. Smart accounts with PQ signatures (vault track) help for user funds outside the pool, not for the chain's consensus or bridges. |
| Setup | Universal: public Hermez Powers of Tau (PLONK since 2026-12-16; no circuit-specific ceremony) | Irrelevant against Q, because Q recovers the trapdoor from the public SRS regardless of how it was made. | — |
| Recovery (seed → notes) | BIP-39 / HKDF / Poseidon derivations | Hash-based, fine | Fine, if backups are not ECDH-encrypted. |

## 3. The PQ-SA construction (live on Robinhood Chain since 2026-12-17)

**Note format.** `precommitment = Poseidon(nullifier, secret, authKeyHash)`, where
`authKeyHash = keccak256(mlDsaPublicKey) mod r`. The withdraw circuit (`Withdraw(20, 1)`, 24,026 constraints) proves
that the spent note commits to the public signal `authKeyHash`. It also requires the change note to commit to a
**fresh** `newAuthKeyHash` (private).

**Spending (`QuantumAuthPrivacyPool.withdraw`)** needs, in order:
1. the classical checks of the base pool: processor, context, roots, nullifier, values;
2. `keccak256(pqPublicKey) mod r == pub[6]` (the key is the one committed in the note);
3. `IPQVerifier.verify(pqPublicKey, withdrawAuthMessage(pub), pqSignature)`. The message is
   `abi.encode("OMEGA_QPP_WITHDRAW_AUTH_V0" domain, chainid, pool, scope, all 7 public signals)`. The public signals
   already contain the `context` (recipient, relayer, fee, processor) and the amount;
4. the PLONK proof (Groth16 before 2026-12-16).

**Ragequit** needs `msg.sender == depositor` **and** an ML-DSA signature over
`("OMEGA_QPP_RAGEQUIT_AUTH_V0", chainid, pool, scope, value, label, nullifierHash, depositor)`. There is **no
classical-only path**:
- the 4-argument ragequit and the 6-signal withdraw do not exist on this contract;
- it has no `receive` / `fallback`;
- the PQ verifier address is immutable and must hold code.

`test_pq_noClassicalOnlyEntryPoints` and `test_pq_constructorRequiresPQVerifier` check this.

**Unlinkability.** Each note uses a **one-time** ML-DSA key. Revealing `authKeyHash` and the public key at withdrawal
does not link to the deposit, because the deposit only published `precommitment`, which hides `authKeyHash`.
**Reusing a PQ key across notes links those withdrawals**, so the client must derive a fresh key per note
(`docs/privacy-notes.md` §3).

### What PQ-SA protects

1. **Separation of spend authority from note secrets.** Classically, and against Q: anyone who obtains only
   `nullifier` / `secret` cannot spend. Those secrets may sit in a proving service, a browser cache or an exported
   backup. Spending also needs the ML-DSA key, which can live in the vault or hardware. This also gives a real
   **view-vs-spend split**: a holder of note secrets can recompute commitments (view) but cannot spend.
2. **Ragequit against an ECDSA break.** Q, after recovering the depositor's secp256k1 key, still cannot ragequit
   without the ML-DSA key.
3. **Intent binding.** The signature covers the exact amount, recipient, relayer, fee, chain and pool. Tested:
   `test_pq_revert_signatureBoundToStatement`, `test_pq_revert_signatureNotReplayableAcrossChains`.

### What PQ-SA does NOT protect (stated plainly)

- **Pool funds against Q.** The binding "this note commits to that `authKeyHash`" is enforced **by the SNARK
  proof** (PLONK-KZG today). Q can forge such proofs, so Q can produce a "valid" withdrawal that claims **its own** `authKeyHash`, a
  fresh nullifier hash and any amount, then sign with its own ML-DSA key. The PQ signature check passes. **PQ-SA
  does not stop a quantum adversary from draining the pool.** The only way to make PQ authorization independent of the
  SNARK is to bind keys to deposits publicly, which links withdrawals to deposits and destroys the privacy the pool
  exists for. We rejected that.
- **Privacy against Q** comes from the proof system's zero-knowledge property plus Poseidon, not from PQ-SA. Note encryption, if it is
  ECDH-only, is broken.
- **The settlement chain** (ECDSA user transactions, sequencer, bridges).
- **The ML-DSA-65 verifier itself.** It comes from the vault track: the deployed pools use the live Solidity
  `MLDSA65Verifier` (~7.2M gas per verification). The unit tests here use `TestOnlyMockPQVerifier`, which is **not a
  signature scheme**. Real costs are added on top of the numbers below: calldata of ~1,952 B public key + ~3,309 B
  signature, plus the verifier's gas.

Measured locally (mock PQ verifier, so the real ML-DSA cost is excluded): PQ-SA `withdraw` **1,140,797 gas** against
**1,085,840–1,120,610** for the classic pool. The circuit grows by +176 constraints, and proving takes ~1.0 s.

## 4. What an end-to-end PQ shielded pool would need

| Component | PQ replacement | Notes |
| --- | --- | --- |
| Proof system | **Transparent hash-based** proofs: STARK / FRI (e.g. Plonky3- or Winterfell-style AIRs). Soundness relies only on collision-resistant hashing. | Must **not** be wrapped in Groth16 / PLONK-KZG for cheap EVM verification. That wrap reintroduces pairing assumptions. |
| On-chain verifier | STARK verifier in **Stylus (WASM)** on 4663. Compute is cheap, but proofs are ~50–200 KB of calldata, so the cost is dominated by data. | Needs an implementation and an independent review. No reviewed Stylus STARK verifier is known to us. |
| Hash inside the circuit | Poseidon2 / Rescue-Prime over a STARK-friendly field, or keep the BN254 Poseidon at a higher cost | Same "PQ-ish" status as Poseidon. |
| Note encryption | ML-KEM-768 (hybrid with X25519) + XChaCha20-Poly1305 | Libraries exist (`@noble/post-quantum`, `@noble/ciphers`). |
| Spend / recovery authorization | ML-DSA-65 or SLH-DSA, proven **inside** the STARK, or signature-free (knowledge of a hash preimage is already PQ). | With a sound PQ proof, PQ-SA's separate signature becomes defence in depth rather than the only PQ layer. |
| Settlement chain | PQ account signatures (vault track), chain-level PQ migration | Outside Omega. |

**Feasibility verdict.** End-to-end PQ privacy pools are **not feasible as a reviewed product in this project now**.
No reviewed, deployed PQ shielded-pool protocol is known to us on any EVM chain. A STARK-based design with a
Stylus verifier is a plausible research track: a multi-month engineering effort plus an independent cryptographic
review. It should be scoped only once Stylus activations reopen on Robinhood Chain (they are paused today) and a Stylus
verifier has real gas numbers. Until then,
Omega offers at most the **PQ-SA** variant under that exact name, with this document linked, and never as a "quantum
privacy pool" without qualification.

## 5. Comparative test matrix (local)

| Property | Classic pool | PQ-SA pool | Test |
| --- | --- | --- | --- |
| Valid ZK proof alone spends | yes | **no** (needs PQ sig) | `test_pq_revert_validZkProofButNoPQSignature` |
| Another key can authorize | n/a | no (`AuthKeyMismatch`; claiming another key breaks the proof) | `test_pq_revert_otherKeyCannotAuthorize` |
| Signature reusable for another statement or chain | n/a | no | `test_pq_revert_signatureBoundToStatement`, `…AcrossChains` |
| Depositor ECDSA alone exits (ragequit) | yes | **no** | `test_pq_ragequitRequiresPQSignature` |
| Classical-only entry point exists | — | no | `test_pq_noClassicalOnlyEntryPoints` |
| Survives SNARK (Groth16 / PLONK-KZG) forgery by Q | no | **no** | not testable; analysed in §3 |
