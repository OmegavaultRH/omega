#!/usr/bin/env bash
# Compiles the circuits and makes their PLONK proving / verifying keys from the PUBLIC Hermez Powers of Tau
# (powersOfTau28_hez_final_15.ptau, the universal setup published by the Polygon Hermez team; README of snarkjs).
# PLONK has no circuit-specific setup: `snarkjs plonk setup` is deterministic (no randomness, no secret), so anyone
# can rebuild the same zkeys, verification keys and Solidity verifiers from this repo and the public ptau file.
# Nothing here is trusted beyond the Hermez ptau itself (54 public contributions + a random beacon).
set -euo pipefail
cd "$(dirname "$0")/.."
SNARKJS=node_modules/.bin/snarkjs
PTAU=${PTAU:-build/ptau/powersOfTau28_hez_final_15.ptau}
# blake2b-512 of powersOfTau28_hez_final_15.ptau as published in the snarkjs README (node_modules/snarkjs/README.md).
PTAU_B2=982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e
[ -f "$PTAU" ] || { echo "missing $PTAU (public Hermez ptau 2^15; see README.md)"; exit 1; }
GOT=$(node -e 'const h=require("crypto").createHash("blake2b512");h.update(require("fs").readFileSync(process.argv[1]));console.log(h.digest("hex"))' "$PTAU")
[ "$GOT" = "$PTAU_B2" ] || { echo "ptau blake2b mismatch: $GOT"; exit 1; }
grep -q "$PTAU_B2" node_modules/snarkjs/README.md || { echo "ptau hash not found in the snarkjs README"; exit 1; }
echo "[ptau] $PTAU blake2b ok (Hermez, published)"
mkdir -p build
for C in ${CIRCUITS:-withdraw_main withdraw_pq_main ragequit_main}; do
  if [ -z "${NO_COMPILE:-}" ]; then
    echo "[circom] $C"
    circom src/$C.circom --r1cs --wasm --sym -o build -l node_modules
    $SNARKJS r1cs info build/$C.r1cs | tee build/$C.r1cs.info.txt
  fi
  echo "[plonk] $C"
  $SNARKJS plonk setup build/$C.r1cs "$PTAU" build/${C}.zkey
  $SNARKJS zkey export verificationkey build/${C}.zkey build/${C}.vkey.json
done
node scripts/export-solidity.js
