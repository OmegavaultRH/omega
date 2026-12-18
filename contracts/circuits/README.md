# Privacy pool circuits

Privacy-Pools-style withdrawal (0xbow v1 design). See `docs/adr/ADR-002-privacy-pools.md`.

**Proof system (since 2026-12-16): PLONK over a universal setup.** The keys come from `snarkjs plonk setup` over the
public Hermez Powers of Tau `build/ptau/powersOfTau28_hez_final_15.ptau` (blake2b
`982372c8…69ae6e`, the value published in the snarkjs README; `build.sh` checks it). PLONK has no circuit-specific
phase and the setup is deterministic: there is no setup secret, and anyone rebuilds the same zkeys and Solidity
verifiers from this repo and the public file. No ceremony is needed (`ceremony/` is kept for history only).
The verifiers built from these keys are deployed on Robinhood Chain mainnet since 2026-12-17
(`contracts/deployments/4663/privacy.json`).

| Path | What |
| --- | --- |
| `src/merkle.circom` | Fixed-depth Poseidon(2) Merkle root |
| `src/withdraw.circom` | `Withdraw(depth, pqAuth)` |
| `src/withdraw_main.circom` | depth 20, classic: 23,855 R1CS constraints → 28,057 PLONK gates (domain 2^15), 6 public signals |
| `src/withdraw_pq_main.circom` | depth 20, PQ-SA (note commits an ML-DSA key hash): 24,031 → 28,416 PLONK gates (2^15), 7 public signals |
| `src/ragequit.circom`, `src/ragequit_main.circom` | `Ragequit()`, circuit revision 2 (RT2-P-07): 1,668 → 2,048 PLONK gates (2^11), 5 public signals |
| `scripts/build.sh` | compile, ptau blake2b check, `plonk setup`, export vkeys, then `export-solidity.js`. `NO_COMPILE=1` reuses build/*.r1cs |
| `scripts/export-solidity.js` | writes `../src/privacy/generated/{WithdrawVerifier,WithdrawPQVerifier,RagequitVerifier,PoseidonBytecode}.sol` (r1cs / zkey sha256 and ptau blake2b in the header); post-processes each verifier with `verifier-postprocess.js` |
| `scripts/verifier-postprocess.js` | inserts `checkField` on every public signal after `checkProofData()` (verifyProof is false for a signal ≥ r); also used by `plan.mjs --privacy` to re-derive the committed body |
| `scripts/fixtures.js` | real PLONK proofs → `fixtures/privacy_fixtures.json` (`proof`: uint256[24], `pub`), consumed by `contracts/test/privacy` |
| `scripts/soundness-r4.js` | R1CS determinism, public-signal order, PLONK vkey = Solidity constants, fresh compile = build r1cs, malicious witnesses (28 expectations) |
| `scripts/redteam-circuit.js` | R1CS / witness red-team checks, incl. RT-11 label-0 and the ragequit circuit |

Verifier ABI: `verifyProof(uint256[24] proof, uint256[n] pub)`. The snarkjs PLONK verifier template does not
range-check public signals (it reduces them mod r, so a prover can make `x + r` verify; red team RT5). Two layers: the
pools refuse any signal ≥ the BN254 scalar field (`InvalidPublicSignal`) before calling it, and the generated verifiers
return false for such a signal (`scripts/verifier-postprocess.js`).
fflonk was evaluated and not used: the withdraw circuits would need `9·2^15 + 18` G1 powers, i.e.
`powersOfTau28_hez_final_18.ptau`, and only the 2^15 file is in the repo.

## Reproduce

```sh
cd contracts/circuits
npm install --prefer-offline
./scripts/build.sh          # ~10 s on the dev Mac; same bytes every run
node scripts/fixtures.js    # ~2 min, 14 PLONK proofs
node scripts/soundness-r4.js
cd .. && forge test --match-path 'test/privacy/*'
```

`contracts/script/deploy/plan.mjs --privacy` repeats the rebuild and refuses to plan if any zkey or verifying key differs.

## Measured (2026-12-16, dev Mac M5, Node 26, PLONK)

- Proving (`plonk.fullProve`, Node, median of 5): withdraw_main 14.7 s (12.7–17.6), ragequit_main 0.98 s.
- Proving in headless Chromium, web worker, 4 threads (median of 5): withdraw_main 15.2 s (18.3 s incl. download and
  checks), ragequit_main 1.77 s.
- Downloads (raw): withdraw_main zkey 76.1 MB, withdraw_pq_main zkey 81.4 MB, ragequit_main zkey 4.4 MB, wasm ~2.5 MB each.
- Gas: `verifyProof` ≈ 265k (withdraw 264,979 median, PQ 265,481, ragequit 263,449; Groth16 was 222,157);
  `withdraw` 1,185,144 with change note, 408,319 without; `ragequit` 302,597–355,563.

## Circuit revision 1 (2026-12-14)

- `label != 0` (circomlib `IsZero`), closing red-team RT-11 (the ASP tree's empty leaf is 0).
- Private input `skipChange` (boolean, allowed only when the remaining value is 0). It makes the
  `newCommitmentHash` output 0 so the pool inserts no change leaf (RT-10). Default 0: a full withdrawal still emits
  a zero-value change note and looks like a partial one. Using 1 reveals that the note was emptied.
- Public signals unchanged. Verifiers and fixtures were regenerated (then with a Groth16 local single-party phase 2;
  superseded by the PLONK keys above).

## Circuit revision 2 (2026-12-15, red team RT2-P-07)

- New circuit `ragequit_main` (`src/ragequit.circom`), the same idea as the 0xbow commitment proof: it proves knowledge
  of `(nullifier, secret)` such that `commitment = Poseidon(value, label, Poseidon(nullifier, secret))` and outputs
  `nullifierHash = Poseidon(nullifier)`. It range-checks `value` to 128 bits and requires `label != 0`. Public signals:
  `[commitment, nullifierHash, value, label, context]`.
- `OmegaPrivacyPool.ragequit(proof, pub)` replaces `ragequit(value, label, nullifier, secret)`, and
  `ShieldedExit.exitRagequit(pool, proof, pub, salt)` replaces the preimage form. The pool requires
  `context == keccak256(abi.encode(keccak256("OMEGA_PRIVACY_POOL_RAGEQUIT_V1"), chainid, pool, SCOPE, msg.sender)) mod r`
  (`ragequitContext(depositor)`), `depositors[label] == msg.sender`, a known commitment and an unspent nullifier hash.
  The nullifier and secret are never published, so a copied, front-run or reverted ragequit cannot be turned into a
  withdrawal of an ASP-approved note. The proof is bound to its depositor, so nobody else can replay it.
- QuantumAuth pools keep their ragequit (preimage + ML-DSA signature): every withdrawal of such a note also needs the
  note key's signature, so a revealed preimage does not let anyone take it.
- The withdraw circuits are unchanged (same r1cs, keys and verifiers). Only `ragequit_main` got a new local
  single-party key (`CIRCUITS=ragequit_main ./scripts/build.sh`); `RagequitVerifier.sol` and both fixture files were
  regenerated. (Groth16 at the time; the PLONK keys above replaced all three circuits' keys, with no ceremony.)

## Dependencies (npm, `package.json`, exact pins)

| Package | Version | License | Use |
| --- | --- | --- | --- |
| circomlib | 2.0.5 | GPL-3.0 | Poseidon, Num2Bits, IsEqual templates |
| snarkjs | 0.7.6 | GPL-3.0 | PLONK setup/prove, Solidity verifier template |
| circomlibjs | 0.1.7 | GPL-3.0 | JS Poseidon (fixtures); `poseidonContract` EVM bytecode generator |
| ethers (transitive via circomlibjs) | 5.8.0 | MIT | keccak / ABI encoding in fixtures |
| circom (system) | 2.2.3 | GPL-3.0 | compiler |

`npm audit` reports advisories in the transitive tree. It is used for local fixture generation only.

## Groth16 measurements (2026-12-14, historical)


- Constraints: 23,855 (classic) / 24,031 (PQ-SA) since revision 1 (was 23,850 / 24,026). Wires 23,900. Private inputs 89.
- Proof generation (`groth16.fullProve`, wasm witness): 0.93–1.27 s per proof.
- Full build including the local ptau: 6 min 53 s wall-clock. Revision 1 rebuild reusing the existing ptau: 19 s.
- Revision 1 fixtures (9 proofs): 0.56–0.67 s per proof.
- Gas (forge traces):
  - `verifyProof` 222,157
  - `withdraw` 1,085,840–1,120,610 (classic), 1,140,797 (PQ-SA with mock PQ verifier)
  - `deposit` 926,112 (first deposit 1,016,664); ≈ 923k per deposit in the revision-1 in-test loop (1,024-root mapping)
  - full `withdraw` with `skipChange` (no insert): ≈ 354k
  - `ragequit` 296,991 with the revision-2 Groth16 ragequit proof (was 169,532 with the preimage)
  - Poseidon(2) ≈ 29k per call; Poseidon(3) ≈ 45k
