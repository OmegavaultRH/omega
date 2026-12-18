// Real PLONK withdraw proofs for shielded-action tests, using the zkeys and wasm in contracts/circuits/build
// (PLONK over the public Hermez ptau; read only, nothing in contracts/circuits is modified by this script).
//
// Two uses:
//   1. `node shielded-prover.cjs fixtures`  → writes test/privacy/fixtures/shielded_fixtures.json (chain 31337,
//      fixed pool / adapter addresses; consumed by test/privacy/actions/ShieldedActionsProofs.t.sol).
//   2. `node shielded-prover.cjs prove <json>` → prints abi.encode(uint256[24] proof,
//      uint256[6] pub) for vm.ffi (fork test: test/fork/ShieldedSwapFork.t.sol). The caller passes the context the
//      pool computed on the fork, so nothing chain-specific is hard-coded here.
//   3. `node shielded-prover.cjs prove-ragequit <json>` → abi.encode(uint256[24] proof, uint256[5] pub) of a ragequit proof
//      (circuit revision 2, RT2-P-07). json: { value, label, nullifier, secret, context } with
//      context = pool.ragequitContext(depositor) read from the chain by the caller.
// All note secrets are deterministic TEST VALUES derived from a public seed. Never reuse them.
"use strict";
const fs = require("fs");
const path = require("path");
const CIRCUITS = path.join(__dirname, "../../../circuits");
const snarkjs = require(path.join(CIRCUITS, "node_modules/snarkjs"));
const { buildPoseidon } = require(path.join(CIRCUITS, "node_modules/circomlibjs"));
const { utils } = require(path.join(CIRCUITS, "node_modules/ethers"));

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const DEPTH = 20;
const E = 10n ** 18n;

let P;
const H = (...xs) => P.F.toObject(P(xs));
const keccak = (types, values) => BigInt(utils.keccak256(utils.defaultAbiCoder.encode(types, values)));
const keccakPacked = (types, values) => BigInt(utils.solidityKeccak256(types, values));
const seeded = (tag) => BigInt(utils.keccak256(utils.toUtf8Bytes("omega-shielded-test-seed/" + tag))) % R;

const CONTEXT_DOMAIN = BigInt(utils.keccak256(utils.toUtf8Bytes("OMEGA_PRIVACY_POOL_WITHDRAW_V1")));
const RAGEQUIT_CONTEXT_DOMAIN = BigInt(utils.keccak256(utils.toUtf8Bytes("OMEGA_PRIVACY_POOL_RAGEQUIT_V1")));
/** Mirror of OmegaPrivacyPool.ragequitContext(depositor). */
const ragequitContextOf = (chainId, pool, scope, depositor) =>
  keccak(["uint256", "uint256", "address", "uint256", "address"], [RAGEQUIT_CONTEXT_DOMAIN, chainId, pool, scope, depositor]) % R;
const scopeOf = (pool, chainId, asset) => keccakPacked(["address", "uint256", "address"], [pool, chainId, asset]) % R;
const labelOf = (scope, nonce) => keccakPacked(["uint256", "uint256"], [scope, nonce]) % R;
/** Mirror of PrivacyPoolBase.computeContext (V1). */
const contextOf = (chainId, pool, scope, w) =>
  keccak(
    ["bytes32", "uint256", "address", "uint256", "address", "address", "address", "uint256", "bytes32"],
    [utils.hexZeroPad(utils.hexlify(CONTEXT_DOMAIN), 32), chainId, pool, scope, w.processor, w.recipient, w.feeRecipient, w.relayFee, utils.keccak256(w.data)]
  ) % R;

class Tree {
  constructor() {
    this.leaves = [];
    this.zeros = [0n];
    for (let i = 0; i < DEPTH; i++) this.zeros.push(H(this.zeros[i], this.zeros[i]));
  }
  insert(l) { this.leaves.push(BigInt(l)); return this.leaves.length - 1; }
  layers() {
    const ls = [this.leaves.slice()];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const cur = ls[lvl], next = [];
      for (let i = 0; i < Math.ceil(cur.length / 2); i++)
        next.push(H(cur[2 * i], 2 * i + 1 < cur.length ? cur[2 * i + 1] : this.zeros[lvl]));
      ls.push(next);
    }
    return ls;
  }
  root() { const ls = this.layers(); return ls[DEPTH].length ? ls[DEPTH][0] : this.zeros[DEPTH]; }
  path(index) {
    const ls = this.layers(), el = [], idx = [];
    for (let lvl = 0; lvl < DEPTH; lvl++) {
      const sib = index ^ 1;
      el.push(sib < ls[lvl].length ? ls[lvl][sib] : this.zeros[lvl]);
      idx.push(index & 1);
      index >>= 1;
    }
    return { el, idx };
  }
}

async function plonk(circuit, input) {
  const wasm = path.join(CIRCUITS, `build/${circuit}_js/${circuit}.wasm`);
  const zkey = path.join(CIRCUITS, `build/${circuit}.zkey`);
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, wasm, zkey);
  const vkey = JSON.parse(fs.readFileSync(path.join(CIRCUITS, `build/${circuit}.vkey.json`)));
  if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error("offchain verify failed");
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace("][", "],[");
  const [pr, pub] = JSON.parse("[" + cd + "]");
  return { proof: pr.map((x) => BigInt(x)), pub: pub.map((x) => BigInt(x)) };
}

/**
 * Prove a classic (6-signal) withdrawal.
 * spec: { leaves[], aspLabels[], leafIndex, value, label, nullifier, secret, withdrawn, context,
 *         changeNullifier, changeSecret, skipChange }
 */
async function proveWithdraw(spec) {
  const tree = new Tree(), asp = new Tree();
  spec.leaves.forEach((l) => tree.insert(l));
  spec.aspLabels.forEach((l) => asp.insert(l));
  const label = BigInt(spec.label);
  const ai = asp.leaves.indexOf(label);
  if (ai < 0) throw new Error("label not in ASP set");
  const sp = tree.path(Number(spec.leafIndex)), ap = asp.path(ai);
  const input = {
    withdrawnValue: BigInt(spec.withdrawn), stateRoot: tree.root(), aspRoot: asp.root(), context: BigInt(spec.context),
    authKeyHash: 0n,
    label, existingValue: BigInt(spec.value), existingNullifier: BigInt(spec.nullifier), existingSecret: BigInt(spec.secret),
    newNullifier: BigInt(spec.changeNullifier), newSecret: BigInt(spec.changeSecret), newAuthKeyHash: 0n,
    skipChange: spec.skipChange ? 1n : 0n,
    statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
  const p = await plonk("withdraw_main", input);
  return { ...p, stateRoot: tree.root(), aspRoot: asp.root() };
}

/**
 * Prove a classical ragequit (5 signals: commitment, nullifierHash, value, label, context).
 * spec: { value, label, nullifier, secret, context }
 */
async function proveRagequit(spec) {
  const input = { value: BigInt(spec.value), label: BigInt(spec.label), context: BigInt(spec.context),
    nullifier: BigInt(spec.nullifier), secret: BigInt(spec.secret) };
  const p = await plonk("ragequit_main", input);
  if (p.pub[1] !== H(input.nullifier)) throw new Error("ragequit nullifier hash mismatch");
  return p;
}

// ------------------------------------------------------------------ CLI: prove (ffi)
async function cliProve(json) {
  P = await buildPoseidon();
  const p = await proveWithdraw(JSON.parse(json));
  const enc = utils.defaultAbiCoder.encode(
    ["uint256[24]", "uint256[6]"],
    [p.proof, p.pub]
  );
  process.stdout.write(enc);
}

async function cliProveRagequit(json) {
  P = await buildPoseidon();
  const p = await proveRagequit(JSON.parse(json));
  const enc = utils.defaultAbiCoder.encode(
    ["uint256[24]", "uint256[5]"],
    [p.proof, p.pub]
  );
  process.stdout.write(enc);
}

// ------------------------------------------------------------------ CLI: fixtures (31337)
const ADDR = {
  source: "0x00000000000000000000000000000000000a0011", // native pool the notes are spent from
  target: "0x00000000000000000000000000000000000a0012", // second native pool (send target)
  sendAdapter: "0x00000000000000000000000000000000000a0021",
  revertingAdapter: "0x00000000000000000000000000000000000a0022",
  relayer: "0x00000000000000000000000000000000000c0001",
  self: "0x00000000000000000000000000000000000d0009",
  eoa: "0x00000000000000000000000000000000000d0001",
  stealth: "0x00000000000000000000000000000000000d5564",
  depositor: "0x00000000000000000000000000000000000b0001",
  exitOwner: "0x00000000000000000000000000000000000e0010", // receives a ragequit of an action-created note
};
const EXIT_SALT = utils.keccak256(utils.toUtf8Bytes("omega-shielded-test-exit-salt"));
const EXIT_C = utils.keccak256(utils.defaultAbiCoder.encode(["address", "bytes32"], [ADDR.exitOwner, EXIT_SALT]));
const ZERO = "0x0000000000000000000000000000000000000000";
const SEND_TYPE = "tuple(uint8 mode, address pool, uint256 precommitment, address stealthAddress, bytes ephemeralPubKey, uint8 viewTag, bytes32 exitCommitment, uint16 maxFeeBps)";
const ZERO32 = "0x" + "00".repeat(32);
const encSend = (o) => utils.defaultAbiCoder.encode([SEND_TYPE], [o]);

async function cliFixtures() {
  P = await buildPoseidon();
  const CHAIN = 31337n, FEE_BPS = 50n;
  const scope = scopeOf(ADDR.source, CHAIN, ZERO);
  const notes = [0, 1, 2, 3].map((i) => {
    const amount = E;
    const value = amount - (amount * FEE_BPS) / 10000n;
    const nullifier = seeded(`note${i}/nullifier`), secret = seeded(`note${i}/secret`);
    const precommitment = H(nullifier, secret);
    const label = labelOf(scope, BigInt(i + 1));
    return { amount, value, nullifier, secret, precommitment, label, commitment: H(value, label, precommitment) };
  });
  const leaves = notes.map((n) => n.commitment), aspLabels = notes.map((n) => n.label);
  const recipientPre = (tag) => H(seeded(`recipient/${tag}/nullifier`), seeded(`recipient/${tag}/secret`));
  const recipient = (tag) => ({ nullifier: seeded(`recipient/${tag}/nullifier`).toString(), secret: seeded(`recipient/${tag}/secret`).toString(), precommitment: recipientPre(tag).toString() });
  const out = {
    _warning: "EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS. Deterministic test secrets; local test setup, not a trusted setup.",
    chainId: CHAIN.toString(), feeBps: FEE_BPS.toString(), addresses: ADDR, scope: scope.toString(),
    notes: notes.map((n) => Object.fromEntries(Object.entries(n).map(([k, v]) => [k, v.toString()]))),
    recipients: {}, proofs: {},
  };
  const cases = [
    { name: "sendToTarget", note: 0, withdrawn: notes[0].value, skip: false,
      w: { processor: ADDR.relayer, recipient: ADDR.sendAdapter, feeRecipient: ADDR.relayer, relayFee: E / 100n,
        data: encSend({ mode: 1, pool: ADDR.target, precommitment: recipientPre("bob"), stealthAddress: ZERO, ephemeralPubKey: "0x", viewTag: 0, exitCommitment: EXIT_C, maxFeeBps: 100 }) } },
    { name: "sendSamePool", note: 1, withdrawn: E / 2n, skip: false,
      w: { processor: ADDR.self, recipient: ADDR.sendAdapter, feeRecipient: ZERO, relayFee: 0n,
        data: encSend({ mode: 1, pool: ADDR.source, precommitment: recipientPre("carol"), stealthAddress: ZERO, ephemeralPubKey: "0x", viewTag: 0, exitCommitment: EXIT_C, maxFeeBps: 100 }) } },
    { name: "sendStealth", note: 2, withdrawn: notes[2].value, skip: true,
      w: { processor: ADDR.relayer, recipient: ADDR.sendAdapter, feeRecipient: ADDR.relayer, relayFee: E / 200n,
        data: encSend({ mode: 2, pool: ZERO, precommitment: 0n, stealthAddress: ADDR.stealth,
          ephemeralPubKey: "0x02" + "11".repeat(32), viewTag: 0x5a, exitCommitment: ZERO32, maxFeeBps: 100 }) } },
    { name: "revertingAdapter", note: 3, withdrawn: notes[3].value, skip: true,
      w: { processor: ADDR.self, recipient: ADDR.revertingAdapter, feeRecipient: ZERO, relayFee: 0n, data: "0xdeadbeef" } },
    { name: "eoaWithData", note: 3, withdrawn: notes[3].value, skip: true,
      w: { processor: ADDR.self, recipient: ADDR.eoa, feeRecipient: ZERO, relayFee: 0n, data: "0xdeadbeef" } },
  ];
  out.recipients = { bob: recipientPre("bob").toString(), carol: recipientPre("carol").toString() };
  out.recipientNotes = { bob: recipient("bob"), carol: recipient("carol") };
  out.exit = { owner: ADDR.exitOwner, salt: EXIT_SALT, commitment: EXIT_C };
  for (const c of cases) {
    const n = notes[c.note];
    const context = contextOf(CHAIN, ADDR.source, scope, c.w);
    const p = await proveWithdraw({ leaves, aspLabels, leafIndex: c.note, value: n.value, label: n.label,
      nullifier: n.nullifier, secret: n.secret, withdrawn: c.withdrawn, context,
      changeNullifier: seeded(`${c.name}/change/nullifier`), changeSecret: seeded(`${c.name}/change/secret`), skipChange: c.skip });
    if (p.pub[5] !== context) throw new Error("context signal mismatch");
    out.proofs[c.name] = {
      processor: c.w.processor, recipient: c.w.recipient, feeRecipient: c.w.feeRecipient, relayFee: c.w.relayFee.toString(),
      data: c.w.data, withdrawnValue: c.withdrawn.toString(), context: context.toString(),
      proof: p.proof.map(String), pub: p.pub.map(String),
    };
  }
  // Circuit revision 2 (RT2-P-07): ragequit proofs.
  //  - depositorNote3: the depositor's own ragequit of notes[3] in the source pool;
  //  - exitBob: the exit owner's exitRagequit of bob's note that sendToTarget creates in the target pool. The send
  //    adapter is that note's depositor, so the context names the adapter.
  const rq = async (pool, poolScope, depositor, value, label, nullifier, secret, precommitment) => {
    const context = ragequitContextOf(CHAIN, pool, poolScope, depositor);
    const p = await proveRagequit({ value, label, nullifier, secret, context });
    if (p.pub[0] !== H(BigInt(value), BigInt(label), BigInt(precommitment))) throw new Error("ragequit commitment mismatch");
    return { pool, depositor, value: value.toString(), label: label.toString(), context: context.toString(),
      proof: p.proof.map(String), pub: p.pub.map(String) };
  };
  const n3 = notes[3];
  const targetScope = scopeOf(ADDR.target, CHAIN, ZERO);
  const sendCase = out.proofs.sendToTarget;
  const delivered = BigInt(sendCase.withdrawnValue) - BigInt(sendCase.relayFee);
  const bobValue = delivered - (delivered * FEE_BPS) / 10000n;
  const bobLabel = labelOf(targetScope, 1n);
  out.ragequits = {
    depositorNote3: await rq(ADDR.source, scope, ADDR.depositor, n3.value, n3.label, n3.nullifier, n3.secret, n3.precommitment),
    exitBob: await rq(ADDR.target, targetScope, ADDR.sendAdapter, bobValue, bobLabel,
      seeded("recipient/bob/nullifier"), seeded("recipient/bob/secret"), recipientPre("bob")),
  };
  out.aspRoot = (() => { const t = new Tree(); aspLabels.forEach((l) => t.insert(l)); return t.root().toString(); })();
  const dir = path.join(__dirname, "../fixtures");
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "shielded_fixtures.json");
  fs.writeFileSync(f, JSON.stringify(out, null, 2) + "\n");
  console.log("wrote", f);
}

module.exports = { proveWithdraw, proveRagequit, contextOf, ragequitContextOf, scopeOf, labelOf, Tree };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const run = cmd === "prove" ? cliProve(arg) : cmd === "prove-ragequit" ? cliProveRagequit(arg) : cmd === "fixtures" ? cliFixtures() : Promise.reject(new Error("usage: prove <json> | prove-ragequit <json> | fixtures"));
  run.then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
}
