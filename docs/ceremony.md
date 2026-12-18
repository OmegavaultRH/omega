# Setup ceremony: not needed (history)

Status (2026-12-16): **no ceremony is needed and none will be run.** The privacy proofs are PLONK (snarkjs 0.7.6,
BN254) over the public Hermez Powers of Tau `powersOfTau28_hez_final_15.ptau`. PLONK has no circuit-specific setup:
`snarkjs plonk setup` is deterministic (no randomness, no secret), so anyone rebuilds the same proving keys,
verification keys and Solidity verifiers from the repository and the public ptau file
(`contracts/circuits/scripts/build.sh`). `plan.mjs --privacy` does that rebuild itself and refuses to plan if a key
or verifier differs by one byte. There is no Railway `ceremony` service to create and no participants to invite.
Canonical facts: `docs/privacy/deploy-addon.md` ("Proof system").

## Why no Omega secret exists

| | |
| --- | --- |
| Scheme | PLONK, BN254, KZG commitments; proof `uint256[24]` (snarkjs calldata order) |
| Universal setup | Hermez `powersOfTau28_hez_final_15.ptau`: 54 public contributions + a random beacon, from the Perpetual Powers of Tau. Secure if one of those participants was honest |
| ptau blake2b | `982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e`, as published in the snarkjs README ("Prepare phase 2", row 15; also in the pinned `node_modules/snarkjs/README.md`) |
| ptau sha256 (computed here) | `3ef2ecc5b75d687048cf2d59195119b42fb07c5af639c5f283d84bfa69829e7f`, 37,831,832 bytes |
| `snarkjs powersoftau verify` | `Powers of Tau Ok!` (2026-12-14): 54 named contributions plus the beacon |
| Circuit keys | `withdraw_main`, `withdraw_pq_main`, `ragequit_main`: `snarkjs plonk setup <r1cs> <ptau>`; no per-circuit contribution, so no per-circuit secret |
| Verifiers | `contracts/src/privacy/generated/*Verifier.sol`: the snarkjs PLONK export plus one generator step (`contracts/circuits/scripts/verifier-postprocess.js`) that refuses any public signal ≥ r |

The mirror the ptau is downloaded from does not matter: only the blake2b does (on 2026-12-14
`https://circom.info/powersOfTau28_hez_final_15.ptau` served the file; older Hermez mirrors returned HTTP 403).

## History (2026-12-14 to 2026-12-16)

Until 2026-12-16 the circuits used Groth16, which needs a circuit-specific "phase 2" on top of the universal ptau.
Phase 1 already used the same Hermez file. For phase 2 a multi-party ceremony was built and dry-run: coordinator,
participant and verify scripts (`contracts/circuits/ceremony/`), a no-install browser path (`/ceremony` in the web
app) and a hosted Railway service (`infra/railway/ceremony/`). Local dry runs with three simulated participants passed
on the command line (2026-12-14), in the browser (Playwright `ceremony_browser_3p`, 2026-12-15), with the third
circuit `ragequit_main` added by circuit revision 2 (red team RT2-P-07, 2026-12-15) and through the hosted service
(`ceremony_hosted_3p`, 2026-12-15). The real ceremony was never run.

On 2026-12-16 the founder decided against any project-specific setup, and the circuits moved to PLONK over the same
public ptau. That removed the ceremony step entirely. The ceremony tooling is kept in the repository for reference
only; no deployed contract and no plan depends on it.

Cost of the switch (ADR-002 addendum): `verifyProof` ≈ 265k gas (was 222k), proof 24 words (768 bytes), withdraw
zkey 76 MB (was 11 MB), about 15 s per withdraw proof in Node or in the browser with 4 threads (was about 1 s).
fflonk was not used: it would need `powersOfTau28_hez_final_18.ptau`.
