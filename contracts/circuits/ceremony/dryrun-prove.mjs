#!/usr/bin/env node
// Proves that keys from a ceremony directory work for the SAME statements the committed test fixtures use.
//
//   node ceremony/dryrun-prove.mjs <ceremony dir>
//
// Rebuilds the witness inputs of three committed fixtures (fixtures/privacy_fixtures.json: native.withdrawals.full on
// withdraw_main, pq.withdrawals.partial on withdraw_pq_main, native.ragequits.carol on ragequit_main) from the values
// stored in the fixture file, proves them
// with the ceremony's final zkey + its own wasm, and checks:
//   - the public signals equal the fixture's public signals exactly (same circuit, same statement);
//   - the new proof verifies under the ceremony vkey;
//   - the OLD fixture proof does NOT verify under the ceremony vkey (the keys really are different).
// Writes <dir>/proofs/<circuit>.calldata.json for an on-chain (forge) check. Reads the fixtures; never writes them.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { CIRCUITS_ROOT, snarkjs, readJson, writeJson, die } from "./lib.mjs";

const require = createRequire(import.meta.url);
const { buildPoseidon } = require(path.join(CIRCUITS_ROOT, "node_modules/circomlibjs"));
const { utils } = require(path.join(CIRCUITS_ROOT, "node_modules/ethers"));

const dir = process.argv[2] ? path.resolve(process.argv[2]) : die("usage: node ceremony/dryrun-prove.mjs <ceremony dir>");
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const DEPTH = 20;
const fx = readJson(path.join(CIRCUITS_ROOT, "fixtures/privacy_fixtures.json"));
const t = readJson(path.join(dir, "transcript.json"));
const P = await buildPoseidon();
const H = (...xs) => P.F.toObject(P(xs));
const authHash = (pk) => (pk === "0x" ? 0n : BigInt(utils.keccak256(pk)) % R);

function tree(leaves) {
  const zeros = [0n];
  for (let i = 0; i < DEPTH; i++) zeros.push(H(zeros[i], zeros[i]));
  const layers = [leaves.slice()];
  for (let l = 0; l < DEPTH; l++) {
    const cur = layers[l], nxt = [];
    for (let i = 0; i < Math.ceil(cur.length / 2); i++) nxt.push(H(cur[2 * i], 2 * i + 1 < cur.length ? cur[2 * i + 1] : zeros[l]));
    layers.push(nxt);
  }
  return {
    root: layers[DEPTH][0],
    path(index) {
      const el = [], idx = [];
      for (let l = 0; l < DEPTH; l++) {
        const sib = index ^ 1;
        el.push(sib < layers[l].length ? layers[l][sib] : zeros[l]);
        idx.push(index & 1);
        index >>= 1;
      }
      return { el, idx };
    },
  };
}

function inputFor(pool, w, leafIndex) {
  const deps = pool.deposits.map((d) => ({ ...d, value: BigInt(d.value), label: BigInt(d.label), nullifier: BigInt(d.nullifier),
    secret: BigInt(d.secret), commitment: BigInt(d.commitment), authKeyHash: BigInt(d.authKeyHash) }));
  const state = tree(deps.map((d) => d.commitment));
  const asp = tree(deps.map((d) => d.label));
  if (state.root.toString() !== w.stateRoot) die("rebuilt state root differs from the fixture");
  if (asp.root.toString() !== pool.aspRoot) die("rebuilt ASP root differs from the fixture");
  const n = deps[leafIndex], sp = state.path(leafIndex), ap = asp.path(leafIndex);
  return {
    withdrawnValue: BigInt(w.withdrawnValue), stateRoot: state.root, aspRoot: asp.root, context: BigInt(w.context),
    authKeyHash: n.authKeyHash, label: n.label, existingValue: n.value, existingNullifier: n.nullifier, existingSecret: n.secret,
    newNullifier: BigInt(w.changeNullifier), newSecret: BigInt(w.changeSecret), newAuthKeyHash: authHash(w.changeAuthPk),
    skipChange: 0n, statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
}

/** ragequit_main (circuit revision 2): the note's preimage plus the depositor-bound context stored in the fixture. */
function ragequitInputFor(pool, rq, depIndex) {
  const d = pool.deposits[depIndex];
  if (d.depositor.toLowerCase() !== rq.depositor.toLowerCase()) die("ragequit fixture depositor differs");
  return { value: BigInt(rq.value), label: BigInt(rq.label), context: BigInt(rq.context), nullifier: BigInt(d.nullifier), secret: BigInt(d.secret) };
}

const cases = [
  { circuit: "withdraw_main", label: "native.withdrawals.full", w: fx.native.withdrawals.full, input: () => inputFor(fx.native, fx.native.withdrawals.full, 1) },
  { circuit: "withdraw_pq_main", label: "pq.withdrawals.partial", w: fx.pq.withdrawals.partial, input: () => inputFor(fx.pq, fx.pq.withdrawals.partial, 0) },
  { circuit: "ragequit_main", label: "native.ragequits.carol", w: fx.native.ragequits.carol, input: () => ragequitInputFor(fx.native, fx.native.ragequits.carol, 2) },
];
fs.mkdirSync(path.join(dir, "proofs"), { recursive: true });
let failed = 0;
const report = [];
for (const c of cases) {
  const wasm = path.join(dir, "r1cs", `${c.circuit}_js`, `${c.circuit}.wasm`);
  const zkey = path.join(dir, t.final[c.circuit].zkey.file);
  const vkey = readJson(path.join(dir, t.final[c.circuit].vkey.file));
  const t0 = Date.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(c.input(), wasm, zkey);
  const ms = Date.now() - t0;
  const samePub = JSON.stringify(publicSignals) === JSON.stringify(c.w.pub);
  const verifies = await snarkjs.groth16.verify(vkey, publicSignals, proof);
  const oldProof = { pi_a: [c.w.a[0], c.w.a[1], "1"], pi_b: [[c.w.b[1], c.w.b[0]], [c.w.b[3], c.w.b[2]], ["1", "0"]], pi_c: [c.w.c[0], c.w.c[1], "1"], protocol: "groth16", curve: "bn128" };
  const oldVerifies = await snarkjs.groth16.verify(vkey, c.w.pub, oldProof);
  // control: the old proof must still verify under the committed test key, otherwise the rejection above means nothing
  const committedVk = path.join(CIRCUITS_ROOT, "build", `${c.circuit}.vkey.json`);
  const oldUnderCommitted = fs.existsSync(committedVk) ? await snarkjs.groth16.verify(readJson(committedVk), c.w.pub, oldProof) : null;
  const cd = JSON.parse("[" + (await snarkjs.groth16.exportSolidityCallData(proof, publicSignals)) + "]");
  writeJson(path.join(dir, "proofs", `${c.circuit}.calldata.json`), { fixture: c.label, a: cd[0], b: cd[1], c: cd[2], pub: cd[3],
    oldFixtureProof: { a: c.w.a, b: [[c.w.b[0], c.w.b[1]], [c.w.b[2], c.w.b[3]]], c: c.w.c } });
  const r = { circuit: c.circuit, fixture: c.label, proveMs: ms, publicSignalsEqualFixture: samePub, newProofVerifies: verifies, oldFixtureProofRejected: !oldVerifies, oldFixtureProofVerifiesUnderCommittedKey: oldUnderCommitted };
  report.push(r);
  console.log(JSON.stringify(r));
  if (!samePub || !verifies || oldVerifies || oldUnderCommitted === false) failed++;
}
writeJson(path.join(dir, "proofs", "report.json"), report);
console.log(failed ? `FAILED (${failed})` : "OK: ceremony keys prove the fixture statements; old proofs are rejected");
process.exit(failed ? 1 : 0);
