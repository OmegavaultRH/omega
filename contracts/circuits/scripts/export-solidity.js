// Generates contracts/src/privacy/generated/*:
//   - PLONK verifiers (snarkjs `zkey export solidityverifier` PLONK template) from the zkeys scripts/build.sh makes
//     with `snarkjs plonk setup` over the public Hermez ptau (deterministic: no secret, anyone can rebuild them)
//   - Poseidon(1|2|3) EVM bytecode from circomlibjs `poseidonContract.createCode(n)`
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const { poseidonContract } = require("circomlibjs");
const { addPublicSignalFieldChecks } = require("./verifier-postprocess.js");

const root = path.resolve(__dirname, "..");
const outDir = path.resolve(root, "../src/privacy/generated");
fs.mkdirSync(outDir, { recursive: true });
const snarkjs = path.join(root, "node_modules/.bin/snarkjs");
const ver = (p) => require(path.join(root, "node_modules", p, "package.json")).version;
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

const blake2b = (f) => crypto.createHash("blake2b512").update(fs.readFileSync(f)).digest("hex");
const PTAU = path.join(root, "build/ptau/powersOfTau28_hez_final_15.ptau");
const header = (extra) => `// SPDX-License-Identifier: GPL-3.0
// GENERATED FILE - DO NOT EDIT.
// Generator: contracts/circuits/scripts/export-solidity.js
// Tools: circom ${execFileSync("circom", ["--version"]).toString().trim()}, snarkjs ${ver("snarkjs")} (GPL-3.0), circomlib ${ver("circomlib")} (GPL-3.0), circomlibjs ${ver("circomlibjs")} (GPL-3.0)
${extra}
`;

for (const [circ, name, nPub] of [
  ["withdraw_main", "WithdrawVerifier", 6],
  ["withdraw_pq_main", "WithdrawPQVerifier", 7],
  ["ragequit_main", "RagequitVerifier", 5], // circuit revision 2 (RT2-P-07)
]) {
  const zkey = path.join(root, "build", `${circ}.zkey`);
  const tmp = path.join(root, "build", `${circ}.verifier.sol`);
  execFileSync(snarkjs, ["zkey", "export", "solidityverifier", zkey, tmp]);
  let src = fs.readFileSync(tmp, "utf8");
  src = src.replace(/^\/\*[\s\S]*?\*\/\s*/m, ""); // drop template banner (license kept in header)
  src = src.replace(/\/\/ SPDX-License-Identifier:.*\n/, "");
  if (!/contract PlonkVerifier/.test(src)) throw new Error(`${circ}: not a snarkjs PLONK verifier`);
  src = src.replace(/contract PlonkVerifier/, `contract ${name}`);
  if (!src.includes(`uint256[${nPub}] calldata _pubSignals`)) throw new Error(`unexpected public signal count for ${circ}`);
  src = addPublicSignalFieldChecks(src, circ, nPub);
  const prov = `// Source: snarkjs PLONK verifier template, verification key from build/${circ}.zkey
// Setup: snarkjs plonk setup build/${circ}.r1cs (sha256 ${sha256(path.join(root, "build", `${circ}.r1cs`))})
//        over the public Hermez powersOfTau28_hez_final_15.ptau
//        (ptau blake2b ${blake2b(PTAU)}).
// zkey sha256: ${sha256(zkey)} (deterministic: scripts/build.sh rebuilds the same bytes; no setup secret exists)
// Post-processed by the generator: verifyProof returns false for any public signal >= the BN254 scalar field
// (the snarkjs PLONK template reduces signals mod r, so x and x + r would both verify). The pools also reject
// such signals (InvalidPublicSignal) before calling verifyProof.`;
  fs.writeFileSync(path.join(outDir, `${name}.sol`), header(prov) + src);
  console.log("wrote", name);
}

let lib = header(`// Source: circomlibjs poseidonContract.createCode(n) creation bytecode (Poseidon over BN254 scalar field,
// same constants as circomlib poseidon.circom). Deployed contracts expose poseidon(uint256[n]) returns (uint256).`) +
  `pragma solidity ^0.8.20;\n\nlibrary PoseidonBytecode {\n`;
for (const n of [1, 2, 3]) {
  const code = poseidonContract.createCode(n);
  lib += `    /// sha256(creation code) = ${crypto.createHash("sha256").update(Buffer.from(code.slice(2), "hex")).digest("hex")}\n`;
  lib += `    bytes internal constant POSEIDON_${n} = hex"${code.slice(2)}";\n\n`;
}
lib += `    function deploy(bytes memory creationCode) internal returns (address addr) {
        assembly {
            addr := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(addr != address(0) && addr.code.length > 0, "poseidon deploy failed");
    }
}
`;
fs.writeFileSync(path.join(outDir, "PoseidonBytecode.sol"), lib);
console.log("wrote PoseidonBytecode");
