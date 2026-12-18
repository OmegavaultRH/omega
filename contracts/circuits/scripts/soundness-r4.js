// Red team round 4 (2026-12): circuit soundness checks that complement scripts/redteam-circuit.js.
//
// Different methods from the earlier rounds:
//   A. Output determinism by constraint propagation over the compiled R1CS (a light, sound-but-incomplete version of
//      the "unique witness" analysis Picus does): starting from the circuit inputs, a wire becomes "determined" only by
//      a rule that forces a single value. Every OUTPUT (the public commitment and nullifier hashes) must be determined.
//      An output that is not would mean two different public outputs for the same note: a double-spend shape.
//   B. Public-input binding: the r1cs public wire order (by .sym name) must equal the index order the pool contracts
//      use (pub[0..n]); the verifying keys in build/ must equal the constants in src/privacy/generated/*Verifier.sol;
//      the build r1cs must equal a fresh compile of src/ (no stale artefact between source and keys).
//   C. Adversarial witnesses that BYPASS the wasm asserts: a malicious prover writes the .wtns file by hand. For each
//      attack we build the cheapest consistent witness, check the R1CS rejects it, then try to produce a real PLONK
//      proof from it with the build zkey and check that no verifying proof comes out (snarkjs either refuses to prove
//      or the proof does not verify). Control: the honest witness proves and verifies.
// 2026-12-16: proofs are PLONK over the public Hermez ptau (scripts/build.sh); B2 compares the PLONK verifying key.
//
// Usage: node scripts/soundness-r4.js [--no-recompile] [--no-prove]   (exit 0 = all expectations met)
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { readR1cs } = require("r1csfile");
const snarkjs = require("snarkjs");
const { buildPoseidon } = require("circomlibjs");

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const B = path.join(__dirname, "../build");
const SRC = path.join(__dirname, "../src");
const GEN = path.join(__dirname, "../../src/privacy/generated");
const args = new Set(process.argv.slice(2));

let failures = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failures++; };

// The pool contracts read pub[i] with these meanings (OmegaPrivacyPool.withdraw / ragequit,
// QuantumAuthPrivacyPool.withdraw, PrivacyPoolBase._checkWithdrawal / _checkRagequit).
const CIRCUITS = {
  withdraw_main: { verifier: "WithdrawVerifier.sol", pub: ["newCommitmentHash", "existingNullifierHash", "withdrawnValue", "stateRoot", "aspRoot", "context"] },
  withdraw_pq_main: { verifier: "WithdrawPQVerifier.sol", pub: ["newCommitmentHash", "existingNullifierHash", "withdrawnValue", "stateRoot", "aspRoot", "context", "authKeyHash"] },
  ragequit_main: { verifier: "RagequitVerifier.sol", pub: ["commitmentHash", "nullifierHash", "value", "label", "context"] },
};

function readSym(name) {
  const rows = fs.readFileSync(path.join(B, `${name}.sym`), "utf8").trim().split("\n").map((l) => l.split(","));
  const byWire = new Map();
  for (const r of rows) { const w = +r[1]; if (w >= 0 && !byWire.has(w)) byWire.set(w, r[3]); }
  const wireOf = (n) => { const r = rows.find((x) => x[3] === n); return r ? +r[1] : -1; };
  return { byWire, wireOf };
}

// ------------------------------------------------------------------------------------------------ A. determinism
function determinism(r1cs, F) {
  const nIn = r1cs.nOutputs + r1cs.nPubInputs + r1cs.nPrvInputs;
  const known = new Uint8Array(r1cs.nVars);
  known[0] = 1;
  for (let i = r1cs.nOutputs + 1; i <= nIn; i++) known[i] = 1; // public + private inputs (outputs are 1..nOutputs)
  const nz = (m) => Object.keys(m).filter((k) => !F.isZero(m[k])).map(Number);
  const cons = r1cs.constraints.map(([a, b, c]) => ({ a: nz(a), b: nz(b), c: nz(c), raw: [a, b, c] }));
  const isConst = (ws) => ws.every((w) => w === 0);
  const isConstNonZero = (ws, m) => ws.length === 1 && ws[0] === 0 && !F.isZero(m[0]);
  // bit gadget: x*(x-1)=0 in either orientation (circom emits A=[x], B=[x,-1] or similar), C empty
  const boolWires = new Set();
  for (const k of cons) {
    if (k.c.length === 0) {
      const [A, Bm] = k.raw;
      const one = (ws, m) => ws.length === 1 && ws[0] !== 0 && F.eq(m[ws[0]], F.one);
      const xm1 = (ws, m, x) => ws.length === 2 && ws.includes(0) && ws.includes(x) && F.eq(F.add(m[x], m[0]), F.zero);
      if (one(k.a, A) && xm1(k.b, Bm, k.a[0])) boolWires.add(k.a[0]);
      else if (one(k.b, Bm) && xm1(k.a, A, k.b[0])) boolWires.add(k.b[0]);
      else if (k.a.length === 1 && k.a[0] !== 0 && k.b.length === 2 && k.b.includes(k.a[0]) && k.b.includes(0)) {
        // a*(x) * (b*x + c) = 0 with c/b = -1 (x*(1-x) form): coefficient ratio check
        const x = k.a[0];
        if (F.eq(F.add(Bm[x], Bm[0]), F.zero)) boolWires.add(x);
      }
    }
  }
  let conditional = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const k of cons) {
      const unk = new Set([...k.a, ...k.b, ...k.c].filter((w) => !known[w]));
      if (unk.size === 1) {
        const x = [...unk][0];
        const inA = k.a.includes(x), inB = k.b.includes(x), inC = k.c.includes(x);
        if (inC && !inA && !inB) { known[x] = 1; changed = true; continue; }
        if (inA !== inB && !inC) {
          const other = inA ? k.b : k.a, om = inA ? k.raw[1] : k.raw[0];
          if (isConstNonZero(other, om)) { known[x] = 1; changed = true; continue; }
          if (!isConst(other)) conditional.add(x); // x * f = c: unique while f != 0 (IsZero/IsEqual inverse pattern)
        }
      }
      // bit decomposition: linear constraint (A or B empty) whose unknowns are all boolean wires with distinct
      // power-of-two coefficients (up to a common factor) and fewer than 254 of them -> all unique
      if (unk.size > 1 && (k.a.length === 0 || k.b.length === 0)) {
        const lin = k.c; const m = k.raw[2];
        const u = [...unk];
        if (u.length < 254 && u.every((w) => lin.includes(w) && boolWires.has(w)) && !k.a.some((w) => unk.has(w)) && !k.b.some((w) => unk.has(w))) {
          const base = m[u[0]];
          const ratios = u.map((w) => F.toObject(F.div(m[w], base)));
          const exps = new Set();
          let allPow = true;
          for (const r0 of ratios) {
            let r = r0, e = 0; let neg = false;
            if (r > R / 2n) { r = R - r; neg = true; }
            if (neg) { allPow = false; break; }
            // allow ratios 2^e or 2^-e (base may be any bit); normalise later by the min exponent
            if ((r & (r - 1n)) === 0n) { while (r > 1n) { r >>= 1n; e++; } exps.add(e); }
            else { const inv = F.toObject(F.inv(F.e(r0))); let ri = inv; if ((ri & (ri - 1n)) !== 0n) { allPow = false; break; } while (ri > 1n) { ri >>= 1n; e--; } exps.add(e); }
          }
          if (allPow && exps.size === u.length) { for (const w of u) known[w] = 1; changed = true; }
        }
      }
    }
  }
  const outputs = [];
  for (let i = 1; i <= r1cs.nOutputs; i++) outputs.push({ wire: i, determined: !!known[i] });
  let undetermined = 0;
  for (let i = 0; i < r1cs.nVars; i++) if (!known[i]) undetermined++;
  conditional = [...conditional].filter((w) => !known[w]);
  return { outputs, undetermined, conditional, boolCount: boolWires.size };
}

// ------------------------------------------------------------------------------------------------ helpers
function satisfied(r1cs, F, w) {
  const lc = (m) => { let acc = F.zero; for (const k of Object.keys(m)) acc = F.add(acc, F.mul(m[k], F.e(w[+k]))); return acc; };
  for (let i = 0; i < r1cs.constraints.length; i++) {
    const [a, b, c] = r1cs.constraints[i];
    if (!F.eq(F.mul(lc(a), lc(b)), lc(c))) return i;
  }
  return -1;
}

// .wtns v2: magic "wtns", version, nSections=2; section 1 = n8, prime, nWitness; section 2 = values (LE, n8 bytes)
function writeWtns(file, w) {
  const n8 = 32;
  const head = Buffer.alloc(4 + 4 + 4);
  head.write("wtns", 0, "ascii"); head.writeUInt32LE(2, 4); head.writeUInt32LE(2, 8);
  const s1 = Buffer.alloc(4 + 8 + 4 + n8 + 4);
  s1.writeUInt32LE(1, 0); s1.writeBigUInt64LE(BigInt(4 + n8 + 4), 4); s1.writeUInt32LE(n8, 12);
  le(R, n8).copy(s1, 16); s1.writeUInt32LE(w.length, 16 + n8);
  const s2h = Buffer.alloc(12); s2h.writeUInt32LE(2, 0); s2h.writeBigUInt64LE(BigInt(w.length * n8), 4);
  const vals = Buffer.concat(w.map((x) => le(((x % R) + R) % R, n8)));
  fs.writeFileSync(file, Buffer.concat([head, s1, s2h, vals]));
}
function le(x, n) { const b = Buffer.alloc(n); let v = x; for (let i = 0; i < n; i++) { b[i] = Number(v & 0xffn); v >>= 8n; } return b; }

function bits(x, n) { const o = []; for (let i = 0; i < n; i++) o.push((x >> BigInt(i)) & 1n); return o; }

// ------------------------------------------------------------------------------------------------ main
async function main() {
  const P = await buildPoseidon();
  const H = (...xs) => P.F.toObject(P(xs));

  // ---- B1/B2: public signal order and verifier-key binding; A: determinism
  for (const [name, spec] of Object.entries(CIRCUITS)) {
    const r1cs = await readR1cs(path.join(B, `${name}.r1cs`), { loadConstraints: true, loadMap: false });
    const F = r1cs.curve.Fr;
    const { byWire } = readSym(name);
    const nPub = r1cs.nOutputs + r1cs.nPubInputs;
    const names = []; for (let i = 1; i <= nPub; i++) names.push((byWire.get(i) || "?").replace(/^main\./, ""));
    ok(JSON.stringify(names) === JSON.stringify(spec.pub), `${name}: public signal order ${JSON.stringify(names)} = contract pub[] meaning`);

    const vk = JSON.parse(fs.readFileSync(path.join(B, `${name}.vkey.json`), "utf8"));
    const sol = fs.readFileSync(path.join(GEN, spec.verifier), "utf8");
    const c = (k) => { const m = sol.match(new RegExp(`uint(?:256|32|16) constant ${k}\\s*=\\s*(\\d+);`)); return m ? m[1] : null; };
    let keyOk = vk.protocol === "plonk" && vk.curve === "bn128" && vk.nPublic === nPub && c("nPublic") === String(nPub);
    for (const k of ["Qm", "Ql", "Qr", "Qo", "Qc", "S1", "S2", "S3"]) keyOk = keyOk && c(`${k}x`) === vk[k][0] && c(`${k}y`) === vk[k][1];
    keyOk = keyOk && c("X2x1") === vk.X_2[0][0] && c("X2x2") === vk.X_2[0][1] && c("X2y1") === vk.X_2[1][0] && c("X2y2") === vk.X_2[1][1];
    keyOk = keyOk && c("k1") === String(vk.k1) && c("k2") === String(vk.k2) && c("w1") === String(vk.w) && c("n") === String(2 ** vk.power);
    ok(keyOk, `${name}: build PLONK vkey (nPublic ${vk.nPublic}, domain 2^${vk.power}, Qm..S3, X_2, k1, k2, w) = constants in ${spec.verifier}`);
    const arity = sol.match(/uint256\[(\d+)\] calldata _pubSignals/);
    ok(arity && +arity[1] === nPub, `${name}: ${spec.verifier} takes uint256[${arity && arity[1]}] public signals (= ${nPub})`);

    const d = determinism(r1cs, F);
    ok(d.outputs.every((o) => o.determined),
      `${name}: every output is uniquely determined by the inputs (${d.outputs.map((o) => `${byWire.get(o.wire)}=${o.determined ? "unique" : "NOT unique"}`).join(", ")})`);
    const condNames = d.conditional.map((w) => byWire.get(w) || `wire${w}`);
    const expectedFree = condNames.every((n) => /\.inv$/.test(n));
    ok(expectedFree, `${name}: the only non-unique internal wires are IsZero/IsEqual inverses (${condNames.join(", ") || "none"}); ${d.undetermined} wire(s) not reached by propagation, ${d.boolCount} boolean wires`);
  }

  // ---- B3: build r1cs == fresh compile of src (the keys in build/ belong to the current source)
  if (!args.has("--no-recompile")) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omega-r4-circom-"));
    for (const name of Object.keys(CIRCUITS)) {
      try {
        execFileSync("circom", [path.join(SRC, `${name}.circom`), "--r1cs", "-o", tmp, "-l", path.join(__dirname, "../node_modules")], { stdio: "pipe" });
        const h = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
        const a = h(path.join(B, `${name}.r1cs`)), b = h(path.join(tmp, `${name}.r1cs`));
        ok(a === b, `${name}: build/${name}.r1cs equals a fresh circom compile of src/ (sha256 ${a.slice(0, 12)}…)`);
      } catch (e) { ok(false, `${name}: fresh compile failed: ${String(e.message).slice(0, 200)}`); }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---- C: adversarial witnesses (bypassing the wasm asserts), real PLONK proofs from the build zkeys
  const WC = require("../build/withdraw_main_js/witness_calculator.js");
  const RC = require("../build/ragequit_main_js/witness_calculator.js");
  const wwc = await WC(fs.readFileSync(path.join(B, "withdraw_main_js/withdraw_main.wasm")));
  const rwc = await RC(fs.readFileSync(path.join(B, "ragequit_main_js/ragequit_main.wasm")));
  const wr1cs = await readR1cs(path.join(B, "withdraw_main.r1cs"), { loadConstraints: true, loadMap: false });
  const rr1cs = await readR1cs(path.join(B, "ragequit_main.r1cs"), { loadConstraints: true, loadMap: false });
  const wsym = readSym("withdraw_main"), rsym = readSym("ragequit_main");
  const wvk = JSON.parse(fs.readFileSync(path.join(B, "withdraw_main.vkey.json"), "utf8"));
  const rvk = JSON.parse(fs.readFileSync(path.join(B, "ragequit_main.vkey.json"), "utf8"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omega-r4-wtns-"));

  // honest withdraw scenario: one real leaf at index 0 of a depth-20 tree, ASP tree with the label at index 0
  const DEPTH = 20;
  const zeros = [0n]; for (let i = 0; i < DEPTH; i++) zeros.push(H(zeros[i], zeros[i]));
  const rootOf = (leaf) => { let h = leaf; for (let i = 0; i < DEPTH; i++) h = H(h, zeros[i]); return h; };
  const value = 10n ** 18n, label = 0x1234567n, nul = 1111n, sec = 2222n;
  const commitment = H(value, label, H(nul, sec));
  const honest = {
    withdrawnValue: 4n * 10n ** 17n, stateRoot: rootOf(commitment), aspRoot: rootOf(label), context: 42n, authKeyHash: 0n,
    label, existingValue: value, existingNullifier: nul, existingSecret: sec, newNullifier: 3333n, newSecret: 4444n,
    newAuthKeyHash: 0n, skipChange: 0n,
    statePathElements: zeros.slice(0, DEPTH), statePathIndices: Array(DEPTH).fill(0n),
    aspPathElements: zeros.slice(0, DEPTH), aspPathIndices: Array(DEPTH).fill(0n),
  };
  const wHonest = await wwc.calculateWitness(honest, true);
  const WF = wr1cs.curve.Fr, RF = rr1cs.curve.Fr;
  ok(satisfied(wr1cs, WF, wHonest) === -1, "control: honest withdraw witness satisfies the R1CS");

  const set = (w, sym, name, v) => { const i = sym.wireOf(name); if (i < 0) throw new Error(`no wire ${name}`); w[i] = ((v % R) + R) % R; };
  const zkeyMem = {};
  const prove = async (zkey, w, tag) => {
    const f = path.join(tmp, `${tag}.wtns`);
    writeWtns(f, w);
    // in-memory zkey / witness: a refused proof must not leave a file handle for the GC (Node >= 26 throws then)
    zkeyMem[zkey] ??= new Uint8Array(fs.readFileSync(zkey));
    return snarkjs.plonk.prove({ type: "mem", data: zkeyMem[zkey] }, { type: "mem", data: new Uint8Array(fs.readFileSync(f)) });
  };
  // A malicious witness must not yield a verifying proof: snarkjs may refuse to prove it (null) or prove garbage.
  const proveOrNull = async (zkey, w, tag) => { try { return await prove(zkey, w, tag); } catch (e) { return { refused: String(e.message || e).slice(0, 80) }; } };
  const wz = path.join(B, "withdraw_main.zkey"), rz = path.join(B, "ragequit_main.zkey");
  const doProve = !args.has("--no-prove");
  if (doProve) {
    const { proof, publicSignals } = await prove(wz, wHonest, "honest");
    ok(await snarkjs.plonk.verify(wvk, publicSignals, proof), "control: honest withdraw proof verifies");
    // context is a free public input by design (any context gives a valid witness); what binds a proof to its
    // Withdrawal is that the same proof never verifies under another context (relayer redirect / replay).
    for (const [i, nm] of [[5, "context"], [2, "withdrawnValue"], [3, "stateRoot"], [4, "aspRoot"], [0, "newCommitmentHash"], [1, "existingNullifierHash"]]) {
      const ps = publicSignals.slice(); ps[i] = (BigInt(ps[i]) + 1n).toString();
      ok(!(await snarkjs.plonk.verify(wvk, ps, proof)), `withdraw: the honest proof does not verify with ${nm} changed (public input binding)`);
    }
  }

  const attacks = [];
  // C1: overdraw. remaining = existing - withdrawn wraps to r - 1; the prover writes the 128 low bits of r - 1 into rBits.
  attacks.push(["overdraw by 1 wei (remaining = r-1, rBits = low 128 bits)", (w) => {
    const wd = value + 1n; const rem = (value - wd + R) % R;
    set(w, wsym, "main.withdrawnValue", wd); set(w, wsym, "main.remaining", rem);
    bits(wd, 128).forEach((b, i) => set(w, wsym, `main.wBits.out[${i}]`, b));
    bits(rem, 128).forEach((b, i) => set(w, wsym, `main.rBits.out[${i}]`, b));
  }]);
  // C2: skip the change note while value remains (output 0, keepChange 0, skipChange 1)
  attacks.push(["skipChange = 1 with remaining > 0 (silently burn the change, or hide it)", (w) => {
    set(w, wsym, "main.skipChange", 1n); set(w, wsym, "main.keepChange", 0n); set(w, wsym, "main.newCommitmentHash", 0n);
  }]);
  // C3: publish a fresh nullifier hash for the same note (double spend)
  attacks.push(["existingNullifierHash replaced by a fresh value (double-spend shape)", (w) => {
    set(w, wsym, "main.existingNullifierHash", H(9999n));
  }]);
  // C4: label 0 with a consistent ASP path of empty leaves and any inverse
  attacks.push(["label = 0 against an ASP root of empty leaves", (w) => {
    set(w, wsym, "main.label", 0n); set(w, wsym, "main.aspRoot", rootOf(0n)); set(w, wsym, "main.labelIsZero.inv", 1n);
  }]);
  // C5: context swapped after the fact (a relayer redirecting the payout)
  attacks.push(["context changed without recomputing contextSquare", (w) => { set(w, wsym, "main.context", 43n); }]);
  // C6: change note reusing the spent nullifier, IsEqual inverse forced
  attacks.push(["change note reuses the spent nullifier (IsEqual out forced to 0)", (w) => {
    set(w, wsym, "main.newNullifier", nul); set(w, wsym, "main.same.isz.inv", 1n);
  }]);
  // C7: state root of a different tree
  attacks.push(["stateRoot of another tree", (w) => { set(w, wsym, "main.stateRoot", rootOf(H(1n, 2n, 3n))); }]);

  for (const [title, mutate] of attacks) {
    const w = wHonest.slice();
    try { mutate(w); } catch (e) { ok(false, `withdraw attack "${title}": ${e.message}`); continue; }
    const bad = satisfied(wr1cs, WF, w);
    ok(bad !== -1, `withdraw attack "${title}": R1CS rejects the hand-written witness (constraint #${bad})`);
    if (doProve) {
      const r = await proveOrNull(wz, w, "atk");
      const v = r.refused ? false : await snarkjs.plonk.verify(wvk, r.publicSignals, r.proof);
      ok(!v, `withdraw attack "${title}": no verifying PLONK proof (${r.refused ? `prover refused: ${r.refused}` : "proof made, verify = false"})`);
    }
  }

  // ragequit: the depositor proves a note of a DIFFERENT (larger) value under the same nullifier
  const rq = { value, label, context: 77n, nullifier: nul, secret: sec };
  const wr = await rwc.calculateWitness(rq, true);
  ok(satisfied(rr1cs, RF, wr) === -1, "control: honest ragequit witness satisfies the R1CS");
  const rqAttacks = [
    ["claim a larger value for the same commitment", (w) => {
      set(w, rsym, "main.value", value * 2n); bits(value * 2n, 128).forEach((b, i) => set(w, rsym, `main.vBits.out[${i}]`, b));
    }],
    ["commitmentHash replaced by another known leaf", (w) => { set(w, rsym, "main.commitmentHash", H(5n, label, H(6n, 7n))); }],
    ["nullifierHash replaced (ragequit then withdraw the same note)", (w) => { set(w, rsym, "main.nullifierHash", H(nul + 1n)); }],
  ];
  for (const [title, mutate] of rqAttacks) {
    const w = wr.slice(); mutate(w);
    const bad = satisfied(rr1cs, RF, w);
    ok(bad !== -1, `ragequit attack "${title}": R1CS rejects the hand-written witness (constraint #${bad})`);
    if (doProve) {
      const r = await proveOrNull(rz, w, "rq");
      const v = r.refused ? false : await snarkjs.plonk.verify(rvk, r.publicSignals, r.proof);
      ok(!v, `ragequit attack "${title}": no verifying PLONK proof (${r.refused ? `prover refused: ${r.refused}` : "proof made, verify = false"})`);
    }
  }
  if (doProve) {
    const { proof, publicSignals } = await prove(rz, wr, "rqok");
    ok(await snarkjs.plonk.verify(rvk, publicSignals, proof), "control: honest ragequit proof verifies");
    const ps = publicSignals.slice(); ps[4] = (BigInt(ps[4]) + 1n).toString();
    ok(!(await snarkjs.plonk.verify(rvk, ps, proof)), "ragequit: the honest proof does not verify under another depositor's context");
    // public-signal aliasing: snarkjs reduces signals mod r; the raw Solidity template does not range-check them (red
    // team RT5). Two layers: the pools refuse any signal >= r (InvalidPublicSignal, forge RT4ProofMalleability) and the
    // generated verifiers return false for it (verifier-postprocess.js; forge RT5PlonkAliasAndWiring).
    const aliased = publicSignals.slice(); aliased[2] = (BigInt(aliased[2]) + R).toString();
    let aliasOk = false; try { aliasOk = await snarkjs.plonk.verify(rvk, aliased, proof); } catch { aliasOk = false; }
    console.log(`INFO ragequit: snarkjs plonk.verify with value + r -> ${aliasOk} (on-chain: refused by the pool's field check and by the verifier)`);
    const poolSrc = fs.readFileSync(path.join(GEN, "../PrivacyPoolBase.sol"), "utf8") + fs.readFileSync(path.join(GEN, "../OmegaPrivacyPool.sol"), "utf8") + fs.readFileSync(path.join(GEN, "../QuantumAuthPrivacyPool.sol"), "utf8");
    const fieldChecks = (poolSrc.match(/_requireFieldElement\(pub\[i\]\)/g) || []).length;
    ok(/x >= SNARK_SCALAR_FIELD\) revert InvalidPublicSignal/.test(poolSrc) && fieldChecks === 3, `pools: every public signal is range-checked before verifyProof (withdraw, ragequit, PQ withdraw: ${fieldChecks}/3)`);
    for (const [name, n] of [["WithdrawVerifier", 6], ["WithdrawPQVerifier", 7], ["RagequitVerifier", 5]]) {
      const vs = fs.readFileSync(path.join(GEN, `${name}.sol`), "utf8");
      const all = Array.from({ length: n }, (_, i) => `checkField(calldataload(add(_pubSignals, ${i * 32})))`).every((c) => vs.includes(c));
      const before = vs.indexOf(`checkField(calldataload(add(_pubSignals, ${(n - 1) * 32})))`) < vs.indexOf("calculateChallenges(pMem, _pubSignals)");
      ok(all && before, `${name}: every public signal (${n}) is range-checked inside verifyProof before it is used`);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(failures === 0 ? "ALL EXPECTATIONS MET" : `${failures} FAILURE(S)`);
  if (typeof globalThis.curve_bn128 !== "undefined") await globalThis.curve_bn128.terminate();
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
