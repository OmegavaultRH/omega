// PLONK proofs for the privacy ADD-ON fork test (test/fork/PrivacyAddonFork.t.sol), made with the keys in
// contracts/circuits/build (PLONK over the public Hermez ptau; the add-on deploys the verifiers generated from the
// same keys), so these proofs are exactly what a user's device produces. Read-only; writes nothing.
//
//   node addon-prover.cjs withdraw <json>   → abi.encode(uint256[24] proof, uint256[] pub)
//     json: { circuit: "withdraw_main" | "withdraw_pq_main", leaves[], aspLabels[], leafIndex, value, label, nullifier,
//             secret, authKeyHash, withdrawn, context, changeNullifier, changeSecret, changeAuthKeyHash, skipChange }
//   node addon-prover.cjs ragequit <json>   → abi.encode(uint256[24] proof, uint256[5] pub)
//     json: { value, label, nullifier, secret, context }
// Note secrets are TEST VALUES chosen by the test. Never reuse them.
"use strict";
const fs = require("fs");
const path = require("path");
const CIRCUITS = path.join(__dirname, "../../../circuits");
const snarkjs = require(path.join(CIRCUITS, "node_modules/snarkjs"));
const { buildPoseidon } = require(path.join(CIRCUITS, "node_modules/circomlibjs"));
const { utils } = require(path.join(CIRCUITS, "node_modules/ethers"));

const DEPTH = 20;
let P;
const H = (...xs) => P.F.toObject(P(xs));

class Tree {
  constructor(leaves) {
    this.leaves = leaves.map(BigInt);
    this.zeros = [0n];
    for (let i = 0; i < DEPTH; i++) this.zeros.push(H(this.zeros[i], this.zeros[i]));
    this.ls = [this.leaves.slice()];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const cur = this.ls[lvl], next = [];
      for (let i = 0; i < Math.ceil(cur.length / 2); i++) next.push(H(cur[2 * i], 2 * i + 1 < cur.length ? cur[2 * i + 1] : this.zeros[lvl]));
      this.ls.push(next);
    }
  }
  root() { return this.ls[DEPTH].length ? this.ls[DEPTH][0] : this.zeros[DEPTH]; }
  path(index) {
    const el = [], idx = [];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const sib = index ^ 1;
      el.push(sib < this.ls[lvl].length ? this.ls[lvl][sib] : this.zeros[lvl]);
      idx.push(index & 1);
      index >>= 1;
    }
    return { el, idx };
  }
}

function keys(circuit) {
  // The PLONK keys in contracts/circuits/build (public Hermez ptau, deterministic): the same files the app serves.
  const b = path.join(CIRCUITS, "build");
  return {
    wasm: path.join(b, `${circuit}_js`, `${circuit}.wasm`),
    zkey: path.join(b, `${circuit}.zkey`),
    vkey: JSON.parse(fs.readFileSync(path.join(b, `${circuit}.vkey.json`), "utf8")),
  };
}

async function plonk(circuit, input) {
  const k = keys(circuit);
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, k.wasm, k.zkey);
  if (!(await snarkjs.plonk.verify(k.vkey, publicSignals, proof))) throw new Error("offchain verify failed");
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace("][", "],[");
  const [pr, pub] = JSON.parse("[" + cd + "]");
  return { proof: pr, pub };
}

async function withdraw(spec) {
  const tree = new Tree(spec.leaves), asp = new Tree(spec.aspLabels);
  const label = BigInt(spec.label);
  const ai = asp.leaves.indexOf(label);
  if (ai < 0) throw new Error("label not in the ASP set");
  const li = Number(spec.leafIndex);
  const sp = tree.path(li), ap = asp.path(ai);
  const pq = spec.circuit === "withdraw_pq_main";
  if (!pq && spec.circuit !== "withdraw_main") throw new Error("circuit must be withdraw_main or withdraw_pq_main");
  const input = {
    withdrawnValue: BigInt(spec.withdrawn), stateRoot: tree.root(), aspRoot: asp.root(), context: BigInt(spec.context),
    authKeyHash: pq ? BigInt(spec.authKeyHash) : 0n,
    label, existingValue: BigInt(spec.value), existingNullifier: BigInt(spec.nullifier), existingSecret: BigInt(spec.secret),
    newNullifier: BigInt(spec.changeNullifier), newSecret: BigInt(spec.changeSecret), newAuthKeyHash: pq ? BigInt(spec.changeAuthKeyHash ?? 0) : 0n,
    skipChange: spec.skipChange ? 1n : 0n,
    statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
  const p = await plonk(spec.circuit, input);
  return utils.defaultAbiCoder.encode(["uint256[24]", "uint256[]"], [p.proof, p.pub]);
}

async function ragequit(spec) {
  const input = { value: BigInt(spec.value), label: BigInt(spec.label), context: BigInt(spec.context), nullifier: BigInt(spec.nullifier), secret: BigInt(spec.secret) };
  const p = await plonk("ragequit_main", input);
  return utils.defaultAbiCoder.encode(["uint256[24]", "uint256[5]"], [p.proof, p.pub]);
}

module.exports = { Tree };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  (async () => {
    P = await buildPoseidon();
    const spec = JSON.parse(arg);
    if (cmd === "withdraw") return withdraw(spec);
    if (cmd === "ragequit") return ragequit(spec);
    throw new Error("usage: withdraw <json> | ragequit <json>");
  })().then((out) => { process.stdout.write(out); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
}
