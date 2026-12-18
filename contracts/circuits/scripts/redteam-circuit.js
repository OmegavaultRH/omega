// EXPERIMENTAL / LOCAL ONLY. Red-team checks of the withdraw and ragequit circuits.
//
// Runs against build/withdraw_main.{wasm,r1cs,sym} and build/ragequit_main.{wasm,r1cs,sym} (no new setup needed):
//   1. a valid witness satisfies every R1CS constraint (own checker, independent of the wasm asserts);
//   2. malicious inputs are rejected by witness generation (constraint asserts) — value underflow, field-aliased
//      "negative" withdrawals, non-boolean Merkle path bits, reused nullifier, wrong ASP root, values >= 2^128,
//      non-zero authKeyHash in the classic circuit;
//   3. tampering any single witness wire of the critical gadgets (Num2Bits bits, path selectors, IsEqual inverse,
//      outputs) breaks at least one R1CS constraint;
//   4. RT-11 (fixed in circuit revision 1): the ASP tree's empty leaf is 0. Revision 0 accepted label = 0 as a
//      member of any ASP root with an empty slot. Revision 1 adds `label != 0`; this script checks that witness
//      generation rejects label 0 AND proves at the R1CS level that no assignment with label = 0 can satisfy the
//      system (a constraint of the form (k·label)·B = c with constant c != 0).
//   5. RT-10 (circuit revision 1): `skipChange` is boolean, allowed only when the remaining value is 0, and
//      zeroes the change-commitment output.
//   6. RT2-P-07 (circuit revision 2): build/ragequit_main. Only commitment, nullifier hash, value, label and context
//      are public (nullifier and secret are private inputs); outputs are the note's commitment and nullifier hash;
//      value >= 2^128 and label = 0 are rejected; tampering any output, range bit, the label inverse or the context
//      wire breaks the R1CS; a wrong preimage cannot open a given commitment.
// Usage: node scripts/redteam-circuit.js     (exit code 0 = all expectations met)
"use strict";
const path = require("path");
const { buildPoseidon } = require("circomlibjs");
const { readR1cs } = require("r1csfile");
const WC = require("../build/withdraw_main_js/witness_calculator.js");
const fs = require("fs");

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const DEPTH = 20;
const B = path.join(__dirname, "../build");
let P;
const H = (...xs) => P.F.toObject(P(xs));

class Tree {
  constructor() { this.leaves = []; this.zeros = [0n]; for (let i = 0; i < DEPTH; i++) this.zeros.push(H(this.zeros[i], this.zeros[i])); }
  insert(l) { this.leaves.push(l); return this.leaves.length - 1; }
  layers() {
    const ls = [this.leaves.slice()];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const cur = ls[lvl], next = [];
      for (let i = 0; i < Math.ceil(cur.length / 2); i++) next.push(H(cur[2 * i], 2 * i + 1 < cur.length ? cur[2 * i + 1] : this.zeros[lvl]));
      ls.push(next);
    }
    return ls;
  }
  root() { const ls = this.layers(); return ls[DEPTH].length ? ls[DEPTH][0] : this.zeros[DEPTH]; }
  path(index) {
    const ls = this.layers(), el = [], idx = [];
    for (let lvl = 0; lvl < DEPTH; lvl++) { const sib = index ^ 1; el.push(sib < ls[lvl].length ? ls[lvl][sib] : this.zeros[lvl]); idx.push(index & 1); index >>= 1; }
    return { el, idx };
  }
}

function scenario({ label = 123456789n, value = 10n ** 18n, withdrawn = 4n * 10n ** 17n, aspIndexOf } = {}) {
  const nullifier = 1111n, secret = 2222n;
  const pre = H(nullifier, secret);
  const commitment = H(value, label, pre);
  const tree = new Tree(); tree.insert(H(1n, 2n, 3n)); const leaf = tree.insert(commitment);
  const asp = new Tree(); asp.insert(987654321n); if (label !== 0n) asp.insert(label);
  const aIdx = aspIndexOf !== undefined ? aspIndexOf : asp.leaves.indexOf(label);
  const sp = tree.path(leaf), ap = asp.path(aIdx);
  return {
    withdrawnValue: withdrawn, stateRoot: tree.root(), aspRoot: asp.root(), context: 42n, authKeyHash: 0n,
    label, existingValue: value, existingNullifier: nullifier, existingSecret: secret,
    newNullifier: 3333n, newSecret: 4444n, newAuthKeyHash: 0n, skipChange: 0n,
    statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
}

let failures = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failures++; };

async function main() {
  P = await buildPoseidon();
  const wc = await WC(fs.readFileSync(path.join(B, "withdraw_main_js/withdraw_main.wasm")));
  const r1cs = await readR1cs(path.join(B, "withdraw_main.r1cs"), { loadConstraints: true, loadMap: false });
  const F = r1cs.curve.Fr;
  const lc = (m, w) => { let acc = F.zero; for (const k of Object.keys(m)) acc = F.add(acc, F.mul(m[k], F.e(w[+k]))); return acc; };
  const satisfied = (w) => {
    for (let i = 0; i < r1cs.constraints.length; i++) {
      const [a, b, c] = r1cs.constraints[i];
      if (!F.eq(F.mul(lc(a, w), lc(b, w)), lc(c, w))) return i;
    }
    return -1;
  };
  const witness = async (inp) => wc.calculateWitness(inp, true);
  const rejects = async (inp) => { try { await witness(inp); return false; } catch { return true; } };

  // 1. valid witness
  const good = scenario();
  const w = await witness(good);
  ok(satisfied(w) === -1, `valid witness satisfies all ${r1cs.constraints.length} constraints`);
  ok(w[1] === H(good.existingValue - good.withdrawnValue, good.label, H(3333n, 4444n)) && w[2] === H(1111n), "outputs = change commitment, nullifier hash");

  // 2. malicious inputs
  ok(await rejects({ ...good, withdrawnValue: good.existingValue + 1n }), "withdrawn > existing value rejected (remaining range check)");
  ok(await rejects({ ...good, withdrawnValue: R - 1n }), "aliased negative withdrawal (r-1) rejected (128-bit range check)");
  { const s = scenario({ value: 1n << 128n, withdrawn: 1n }); ok(await rejects(s), "existing value = 2^128 rejected"); }
  { const s = scenario({ value: (1n << 128n) + 5n, withdrawn: (1n << 128n) }); ok(await rejects(s), "withdrawn = 2^128 rejected"); }
  { const idx = good.statePathIndices.slice(); idx[0] = 2n; ok(await rejects({ ...good, statePathIndices: idx }), "state path index = 2 rejected (boolean)"); }
  { const idx = good.aspPathIndices.slice(); idx[3] = R - 1n; ok(await rejects({ ...good, aspPathIndices: idx }), "ASP path index = -1 rejected (boolean)"); }
  ok(await rejects({ ...good, newNullifier: good.existingNullifier }), "change note reusing the spent nullifier rejected");
  ok(await rejects({ ...good, newNullifier: good.existingNullifier + R }), "change nullifier aliased by +r rejected (inputs reduced mod r)");
  ok(await rejects({ ...good, aspRoot: good.aspRoot + 1n }), "wrong ASP root rejected");
  ok(await rejects({ ...good, stateRoot: good.stateRoot + 1n }), "wrong state root rejected");
  ok(await rejects({ ...good, authKeyHash: 1n }), "classic circuit: authKeyHash != 0 rejected");
  ok(await rejects({ ...good, newAuthKeyHash: 1n }), "classic circuit: newAuthKeyHash != 0 rejected");
  ok(await rejects({ ...good, label: good.label + 1n }), "label not matching the commitment rejected");

  // 3. single-wire tampering on critical gadgets breaks the R1CS
  const sym = fs.readFileSync(path.join(B, "withdraw_main.sym"), "utf8").split("\n").map((l) => l.split(","));
  const wire = (name) => { const row = sym.find((r) => r[3] === name); return row ? +row[1] : -1; };
  const targets = [
    "main.newCommitmentHash", "main.existingNullifierHash", "main.rBits.out[0]", "main.rBits.out[127]", "main.vBits.out[64]",
    "main.wBits.out[5]", "main.stateTree.left[0]", "main.stateTree.right[7]", "main.aspTree.left[19]", "main.same.isz.inv",
    "main.remaining", "main.statePathIndices[0]", "main.label", "main.skipChange", "main.labelIsZero.inv",
  ];
  for (const t of targets) {
    const i = wire(t);
    if (i < 0) { console.log(`SKIP ${t} (optimised away / not a wire)`); continue; }
    const wt = w.slice(); wt[i] = (wt[i] + 1n) % R;
    ok(satisfied(wt) !== -1, `tampering ${t} (wire ${i}) violates a constraint`);
  }

  // 4. RT-11: label = 0 must be unsatisfiable (circuit revision 1)
  const z = scenario({ label: 0n, aspIndexOf: 1 }); // ASP tree has one real label at index 0; index 1 is empty (= 0)
  ok(await rejects(z), "RT-11: witness generation rejects label = 0 even though 0 is the ASP tree's empty leaf");
  {
    // R1CS-level proof, independent of the wasm asserts: find a constraint A·B = C that mentions the
    // labelIsZero inverse wire where one factor is k·label (k != 0, no other term, no constant) and C is a
    // non-zero constant. With label = 0 that factor is 0 for every assignment, so 0 = C != 0: unsatisfiable.
    const iLabel = wire("main.label"), iInv = wire("main.labelIsZero.inv");
    const onlyLabel = (m) => { const ks = Object.keys(m).filter((k) => !F.isZero(m[k])); return ks.length === 1 && +ks[0] === iLabel; };
    const nonZeroConst = (m) => { const ks = Object.keys(m).filter((k) => !F.isZero(m[k])); return ks.length === 1 && +ks[0] === 0; };
    const mentions = (m, i) => Object.keys(m).some((k) => +k === i && !F.isZero(m[k]));
    const hits = r1cs.constraints.filter(([a, b, c]) => mentions(a, iInv) || mentions(b, iInv) || mentions(c, iInv));
    const proof = hits.find(([a, b, c]) => (onlyLabel(a) || onlyLabel(b)) && nonZeroConst(c));
    ok(iLabel > 0 && iInv > 0 && proof !== undefined,
      `RT-11: R1CS contains (k·label)·inv = c with c != 0 (${hits.length} constraint(s) use the inverse wire): label = 0 is unsatisfiable`);
    // and empirically: patch a valid witness to label = 0 with many inverse values; the system never holds
    const wv = await witness(good);
    let anySat = false;
    for (const inv of [0n, 1n, 2n, R - 1n, 123456789n, wv[iInv]]) {
      const wt = wv.slice(); wt[iLabel] = 0n; wt[iInv] = inv;
      if (satisfied(wt) === -1) anySat = true;
    }
    ok(!anySat, "RT-11: a valid witness patched to label = 0 violates the R1CS for every tried inverse value");
  }

  // 5. RT-10 skipChange flag
  {
    const full = scenario({ withdrawn: 10n ** 18n });
    const wf = await witness({ ...full, skipChange: 1n });
    ok(satisfied(wf) === -1 && wf[1] === 0n, "RT-10: full withdrawal with skipChange = 1 is valid and outputs change commitment 0");
    const wk = await witness(full);
    ok(wk[1] === H(0n, full.label, H(3333n, 4444n)), "RT-10: full withdrawal with skipChange = 0 still emits a zero-value change note");
    ok(await rejects({ ...good, skipChange: 1n }), "RT-10: skipChange = 1 with remaining value > 0 rejected (no silent value loss)");
    ok(await rejects({ ...full, skipChange: 2n }), "RT-10: skipChange = 2 rejected (boolean)");
    ok(await rejects({ ...full, skipChange: R - 1n }), "RT-10: skipChange = -1 rejected (boolean)");
  }

  // 6. RT2-P-07: ragequit circuit (revision 2)
  {
    const rwc = await WC(fs.readFileSync(path.join(B, "ragequit_main_js/ragequit_main.wasm")));
    const rr = await readR1cs(path.join(B, "ragequit_main.r1cs"), { loadConstraints: true, loadMap: false });
    const RF = rr.curve.Fr;
    const rlc = (m, w) => { let acc = RF.zero; for (const k of Object.keys(m)) acc = RF.add(acc, RF.mul(m[k], RF.e(w[+k]))); return acc; };
    const rsat = (w) => { for (let i = 0; i < rr.constraints.length; i++) { const [a, b, c] = rr.constraints[i]; if (!RF.eq(RF.mul(rlc(a, w), rlc(b, w)), rlc(c, w))) return i; } return -1; };
    const rw = async (inp) => rwc.calculateWitness(inp, true);
    const rrejects = async (inp) => { try { await rw(inp); return false; } catch { return true; } };
    const n = 1111n, sct = 2222n, value = 10n ** 18n, label = 123456789n, context = 4242n;
    const g = { value, label, context, nullifier: n, secret: sct };
    const w6 = await rw(g);
    ok(rsat(w6) === -1, `ragequit: valid witness satisfies all ${rr.constraints.length} constraints`);
    ok(w6[1] === H(value, label, H(n, sct)) && w6[2] === H(n), "ragequit: outputs = note commitment, nullifier hash");
    ok(rr.nOutputs === 2 && rr.nPubInputs === 3 && rr.nPrvInputs === 2,
      `ragequit: public = 2 outputs + 3 inputs (value, label, context); nullifier and secret are private (${rr.nOutputs}/${rr.nPubInputs}/${rr.nPrvInputs})`);
    ok(await rrejects({ ...g, value: 1n << 128n }), "ragequit: value = 2^128 rejected (range check)");
    ok(await rrejects({ ...g, value: R - 1n }), "ragequit: aliased negative value (r-1) rejected");
    ok(await rrejects({ ...g, label: 0n }), "ragequit: label = 0 rejected");
    // a wrong preimage gives a different commitment: a proof for (n', s') can never open the victim's commitment
    const wOther = await rw({ ...g, nullifier: n + 1n });
    ok(wOther[1] !== w6[1] && wOther[2] !== w6[2], "ragequit: another nullifier opens a different commitment and nullifier hash");
    const wOtherS = await rw({ ...g, secret: sct + 1n });
    ok(wOtherS[1] !== w6[1], "ragequit: another secret opens a different commitment");
    const rsym = fs.readFileSync(path.join(B, "ragequit_main.sym"), "utf8").split("\n").map((l) => l.split(","));
    const rwire = (name) => { const row = rsym.find((r) => r[3] === name); return row ? +row[1] : -1; };
    for (const t of ["main.commitmentHash", "main.nullifierHash", "main.vBits.out[0]", "main.vBits.out[127]", "main.labelIsZero.inv", "main.contextSquare", "main.value", "main.label"]) {
      const i = rwire(t);
      if (i < 0) { console.log(`SKIP ${t} (optimised away / not a wire)`); continue; }
      const wt = w6.slice(); wt[i] = (wt[i] + 1n) % R;
      ok(rsat(wt) !== -1, `ragequit: tampering ${t} (wire ${i}) violates a constraint`);
    }
    // label = 0 unsatisfiable at the R1CS level (same argument as RT-11)
    const iL = rwire("main.label"), iI = rwire("main.labelIsZero.inv");
    let anySat = false;
    for (const inv of [0n, 1n, 2n, R - 1n, w6[iI]]) { const wt = w6.slice(); wt[iL] = 0n; wt[iI] = inv; if (rsat(wt) === -1) anySat = true; }
    ok(iL > 0 && iI > 0 && !anySat, "ragequit: a valid witness patched to label = 0 violates the R1CS for every tried inverse value");
  }

  console.log(failures === 0 ? "ALL EXPECTATIONS MET" : `${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
