// Generates real PLONK proofs for the Foundry tests in contracts/test/privacy.
// All note secrets here are deterministic TEST VALUES derived from a public seed. Never reuse them.
//
// The Solidity side deploys pools at fixed addresses (forge-std deployCodeTo) on chain id 31337 so that
// scope / label / context computed here match the contracts exactly.
"use strict";
const fs = require("fs");
const path = require("path");
const snarkjs = require("snarkjs");
const { buildPoseidon } = require("circomlibjs");
const { utils } = require("ethers"); // ethers v5, transitive dependency of circomlibjs (MIT)

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n; // BN254 scalar field
const DEPTH = 20;
const CHAIN_ID = 31337n;
const FEE_BPS = 50n;
const E = 10n ** 18n;

const ADDR = {
  poolNative: "0x00000000000000000000000000000000000a0001",
  poolErc20: "0x00000000000000000000000000000000000a0002",
  token: "0x00000000000000000000000000000000000a0003",
  poolPq: "0x00000000000000000000000000000000000a0004",
  alice: "0x00000000000000000000000000000000000b0001",
  bob: "0x00000000000000000000000000000000000b0002",
  carol: "0x00000000000000000000000000000000000b0003",
  relayer: "0x00000000000000000000000000000000000c0001",
  recipient1: "0x00000000000000000000000000000000000d0001",
  recipient2: "0x00000000000000000000000000000000000d0002",
  recipient3: "0x00000000000000000000000000000000000d0003",
  attacker: "0x00000000000000000000000000000000000e0001",
};

const keccak = (types, values) => BigInt(utils.keccak256(utils.defaultAbiCoder.encode(types, values)));
const keccakPacked = (types, values) => BigInt(utils.solidityKeccak256(types, values));
const seeded = (tag) => BigInt(utils.keccak256(utils.toUtf8Bytes("omega-privacy-test-seed/" + tag))) % R;

let P;
const H = (...xs) => P.F.toObject(P(xs));

const scopeOf = (pool, asset) => keccakPacked(["address", "uint256", "address"], [pool, CHAIN_ID, asset]) % R;
const labelOf = (scope, nonce) => keccakPacked(["uint256", "uint256"], [scope, nonce]) % R;
// V1 (shielded actions): the context also commits to keccak256(Withdrawal.data); plain withdrawals use data = 0x.
const CONTEXT_DOMAIN = BigInt(utils.keccak256(utils.toUtf8Bytes("OMEGA_PRIVACY_POOL_WITHDRAW_V1")));
const contextOf = (pool, scope, w) =>
  keccak(
    ["uint256", "uint256", "address", "uint256", "address", "address", "address", "uint256", "bytes32"],
    [CONTEXT_DOMAIN, CHAIN_ID, pool, scope, w.processor, w.recipient, w.feeRecipient, w.relayFee, utils.keccak256(w.data ?? "0x")]
  ) % R;

// Circuit revision 2 (RT2-P-07): the classical ragequit proof's context binds chain, pool, scope and the depositor.
const RAGEQUIT_CONTEXT_DOMAIN = BigInt(utils.keccak256(utils.toUtf8Bytes("OMEGA_PRIVACY_POOL_RAGEQUIT_V1")));
const ragequitContextOf = (pool, scope, depositor) =>
  keccak(["uint256", "uint256", "address", "uint256", "address"], [RAGEQUIT_CONTEXT_DOMAIN, CHAIN_ID, pool, scope, depositor]) % R;

class Tree {
  constructor() {
    this.leaves = [];
    this.zeros = [0n];
    for (let i = 0; i < DEPTH; i++) this.zeros.push(H(this.zeros[i], this.zeros[i]));
  }
  insert(l) { this.leaves.push(l); return this.leaves.length - 1; }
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

const stats = { proofs: [] };

async function prove(circuit, input) {
  const wasm = path.join(__dirname, `../build/${circuit}_js/${circuit}.wasm`);
  const zkey = path.join(__dirname, `../build/${circuit}.zkey`);
  const t0 = process.hrtime.bigint();
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, wasm, zkey);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  stats.proofs.push({ circuit, ms: Math.round(ms) });
  const vkey = JSON.parse(fs.readFileSync(path.join(__dirname, `../build/${circuit}.vkey.json`)));
  if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error("offchain verify failed");
  // PLONK calldata: proof = uint256[24] (snarkjs exportSolidityCallData order), pub = public signals.
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace("][", "],[");
  const [pr, pub] = JSON.parse("[" + cd + "]");
  return { proof: pr.map((x) => BigInt(x).toString()), pub: pub.map((x) => BigInt(x).toString()) };
}

function makeNote(tag, value, label, pq) {
  const nullifier = seeded(tag + "/nullifier");
  const secret = seeded(tag + "/secret");
  const authPk = pq ? utils.hexlify(utils.toUtf8Bytes("TEST-ONLY-MLDSA-PUBKEY/" + tag)) : "0x";
  const authKeyHash = pq ? BigInt(utils.keccak256(authPk)) % R : 0n;
  const precommitment = pq ? H(nullifier, secret, authKeyHash) : H(nullifier, secret);
  return { tag, value, label, nullifier, secret, authPk, authKeyHash, precommitment,
    commitment: label === undefined ? undefined : H(value, label, precommitment) };
}

async function withdrawProof({ circuit, pq, pool, scope, tree, asp, note, leafIndex, withdrawn, w, changeTag, skipChange = false }) {
  if (skipChange && withdrawn !== note.value) throw new Error("skipChange needs a full withdrawal");
  const change = makeNote(changeTag, note.value - withdrawn, note.label, pq);
  const sp = tree.path(leafIndex);
  const ap = asp.path(asp.leaves.indexOf(note.label));
  const context = contextOf(pool, scope, w);
  const input = {
    withdrawnValue: withdrawn, stateRoot: tree.root(), aspRoot: asp.root(), context,
    authKeyHash: note.authKeyHash,
    label: note.label, existingValue: note.value, existingNullifier: note.nullifier, existingSecret: note.secret,
    newNullifier: change.nullifier, newSecret: change.secret, newAuthKeyHash: change.authKeyHash,
    skipChange: skipChange ? 1n : 0n,
    statePathElements: sp.el, statePathIndices: sp.idx, aspPathElements: ap.el, aspPathIndices: ap.idx,
  };
  const p = await prove(circuit, input);
  // circuit revision 1 (RT-10): skipChange = 1 makes the change output 0 (no leaf is inserted on-chain)
  const expectedNew = skipChange ? 0n : H(change.value, note.label, change.precommitment);
  if (BigInt(p.pub[0]) !== expectedNew) throw new Error("change commitment mismatch");
  if (BigInt(p.pub[1]) !== H(note.nullifier)) throw new Error("nullifier hash mismatch");
  return {
    processor: w.processor, recipient: w.recipient, feeRecipient: w.feeRecipient, relayFee: w.relayFee.toString(), data: w.data ?? "0x",
    withdrawnValue: withdrawn.toString(), context: context.toString(), stateRoot: tree.root().toString(),
    changeValue: change.value.toString(), changeNullifier: change.nullifier.toString(), changeSecret: change.secret.toString(),
    changeAuthPk: change.authPk, authPk: note.authPk,
    ...p,
    _change: change,
  };
}

/** Real ragequit proof (ragequit_main) for `note`, made by `depositor` (= msg.sender of pool.ragequit). */
async function ragequitProof({ pool, scope, note, depositor }) {
  const context = ragequitContextOf(pool, scope, depositor);
  const p = await prove("ragequit_main", { value: note.value, label: note.label, context, nullifier: note.nullifier, secret: note.secret });
  if (BigInt(p.pub[0]) !== H(note.value, note.label, note.precommitment)) throw new Error("ragequit commitment mismatch");
  if (BigInt(p.pub[1]) !== H(note.nullifier)) throw new Error("ragequit nullifier hash mismatch");
  if (BigInt(p.pub[4]) !== context) throw new Error("ragequit context mismatch");
  return { depositor, value: note.value.toString(), label: note.label.toString(), context: context.toString(), ...p };
}

const s = (x) => x.toString();
const noteJson = (n, depositor, amount) => ({
  depositor, amount: s(amount), value: s(n.value), label: s(n.label), nullifier: s(n.nullifier), secret: s(n.secret),
  precommitment: s(n.precommitment), commitment: s(n.commitment), nullifierHash: s(H(n.nullifier)),
  authPk: n.authPk, authKeyHash: s(n.authKeyHash),
});
const strip = (w) => { const { _change, ...rest } = w; return rest; };

async function main() {
  P = await buildPoseidon();
  const out = { _warning: "Deterministic TEST secrets (public seed); never reuse them. PLONK keys from the public Hermez ptau (scripts/build.sh).",
    chainId: s(CHAIN_ID), feeBps: s(FEE_BPS), depth: DEPTH, addresses: ADDR, zeros: [] };

  // ---------------- native pool
  {
    const pool = ADDR.poolNative, asset = "0x0000000000000000000000000000000000000000";
    const scope = scopeOf(pool, asset);
    const tree = new Tree(), asp = new Tree();
    out.zeros = tree.zeros.map(s);
    const deps = [[ADDR.alice, 1n * E], [ADDR.bob, 2n * E], [ADDR.carol, E / 2n]];
    const notes = deps.map(([who, amt], i) => {
      const value = amt - (amt * FEE_BPS) / 10000n;
      const n = makeNote("native/dep" + i, value, labelOf(scope, BigInt(i + 1)), false);
      tree.insert(n.commitment); asp.insert(n.label);
      return n;
    });
    const rootAfterDeposits = tree.root();
    // full withdrawal of bob's note through a relayer
    const full = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: notes[1], leafIndex: 1,
      withdrawn: notes[1].value, changeTag: "native/full-change",
      w: { processor: ADDR.relayer, recipient: ADDR.recipient1, feeRecipient: ADDR.relayer, relayFee: E / 100n } });
    // partial withdrawal of alice's note, self-relayed
    const partial = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: notes[0], leafIndex: 0,
      withdrawn: (4n * E) / 10n, changeTag: "native/partial-change",
      w: { processor: ADDR.recipient2, recipient: ADDR.recipient2, feeRecipient: ADDR.recipient2, relayFee: 0n } });
    // withdrawal to a reentrant recipient (carol's note)
    const reentrant = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: notes[2], leafIndex: 2,
      withdrawn: notes[2].value, changeTag: "native/reentrant-change",
      w: { processor: ADDR.attacker, recipient: ADDR.attacker, feeRecipient: ADDR.attacker, relayFee: 0n } });
    // red team RT-02: a proof whose context names feeRecipient = 0x0 with a non-zero relay fee (carol's note)
    const zeroFeeRecipient = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: notes[2], leafIndex: 2,
      withdrawn: notes[2].value, changeTag: "native/zero-fee-recipient-change",
      w: { processor: ADDR.relayer, recipient: ADDR.recipient1, feeRecipient: "0x0000000000000000000000000000000000000000", relayFee: E / 100n } });
    // circuit revision 1 (RT-10): full withdrawal of carol's note with skipChange = 1 (no change leaf on-chain)
    const fullNoChange = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: notes[2], leafIndex: 2,
      withdrawn: notes[2].value, changeTag: "native/full-no-change", skipChange: true,
      w: { processor: ADDR.relayer, recipient: ADDR.recipient3, feeRecipient: ADDR.relayer, relayFee: E / 100n } });
    // after executing full then partial on chain: leaves 3 and 4 are their change commitments
    tree.insert(full._change.commitment);
    tree.insert(partial._change.commitment);
    const changeNote = partial._change;
    const change = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: changeNote, leafIndex: 4,
      withdrawn: changeNote.value, changeTag: "native/change-change",
      w: { processor: ADDR.recipient3, recipient: ADDR.recipient3, feeRecipient: ADDR.recipient3, relayFee: 0n } });
    // circuit revision 2 (RT2-P-07): ragequit proofs. Only commitment, nullifier hash, value, label and a
    // depositor-bound context are public; nullifier and secret stay private.
    const ragequits = {
      alice: await ragequitProof({ pool, scope, note: notes[0], depositor: ADDR.alice }),
      bob: await ragequitProof({ pool, scope, note: notes[1], depositor: ADDR.bob }),
      carol: await ragequitProof({ pool, scope, note: notes[2], depositor: ADDR.carol }),
      // alice's change note after the partial withdrawal (same label, so alice is still its depositor)
      aliceChange: await ragequitProof({ pool, scope, note: changeNote, depositor: ADDR.alice }),
    };
    out.native = {
      pool, scope: s(scope), aspRoot: s(asp.root()), rootAfterDeposits: s(rootAfterDeposits), rootAfterTwoWithdrawals: s(tree.root()),
      deposits: notes.map((n, i) => noteJson(n, deps[i][0], deps[i][1])),
      withdrawals: { full: strip(full), partial: strip(partial), reentrant: strip(reentrant), change: strip(change),
        zeroFeeRecipient: strip(zeroFeeRecipient), fullNoChange: strip(fullNoChange) },
      ragequits,
    };
  }

  // ---------------- ERC-20 pool
  {
    const pool = ADDR.poolErc20, asset = ADDR.token;
    const scope = scopeOf(pool, asset);
    const tree = new Tree(), asp = new Tree();
    const amt = 1000n * E;
    const n = makeNote("erc20/dep0", amt - (amt * FEE_BPS) / 10000n, labelOf(scope, 1n), false);
    tree.insert(n.commitment); asp.insert(n.label);
    const partial = await withdrawProof({ circuit: "withdraw_main", pool, scope, tree, asp, note: n, leafIndex: 0,
      withdrawn: 300n * E, changeTag: "erc20/partial-change",
      w: { processor: ADDR.relayer, recipient: ADDR.recipient1, feeRecipient: ADDR.relayer, relayFee: 1n * E } });
    out.erc20 = { pool, token: asset, scope: s(scope), aspRoot: s(asp.root()), deposits: [noteJson(n, ADDR.alice, amt)],
      withdrawals: { partial: strip(partial) },
      ragequits: { alice: await ragequitProof({ pool, scope, note: n, depositor: ADDR.alice }) } };
  }

  // ---------------- PQ-authorized pool (native)
  {
    const pool = ADDR.poolPq, asset = "0x0000000000000000000000000000000000000000";
    const scope = scopeOf(pool, asset);
    const tree = new Tree(), asp = new Tree();
    const deps = [[ADDR.alice, 1n * E], [ADDR.bob, 1n * E]];
    const notes = deps.map(([who, amt], i) => {
      const n = makeNote("pq/dep" + i, amt - (amt * FEE_BPS) / 10000n, labelOf(scope, BigInt(i + 1)), true);
      tree.insert(n.commitment); asp.insert(n.label);
      return n;
    });
    const partial = await withdrawProof({ circuit: "withdraw_pq_main", pq: true, pool, scope, tree, asp, note: notes[0], leafIndex: 0,
      withdrawn: E / 4n, changeTag: "pq/partial-change",
      w: { processor: ADDR.relayer, recipient: ADDR.recipient1, feeRecipient: ADDR.relayer, relayFee: E / 100n } });
    // circuit revision 1 (RT-10): full withdrawal of bob's PQ note without a change leaf
    const fullNoChange = await withdrawProof({ circuit: "withdraw_pq_main", pq: true, pool, scope, tree, asp, note: notes[1], leafIndex: 1,
      withdrawn: notes[1].value, changeTag: "pq/full-no-change", skipChange: true,
      w: { processor: ADDR.relayer, recipient: ADDR.recipient2, feeRecipient: ADDR.relayer, relayFee: E / 100n } });
    out.pq = { pool, scope: s(scope), aspRoot: s(asp.root()), deposits: notes.map((n, i) => noteJson(n, deps[i][0], deps[i][1])),
      withdrawals: { partial: strip(partial), fullNoChange: strip(fullNoChange) } };
  }

  out.stats = stats;
  const f = path.join(__dirname, "../fixtures/privacy_fixtures.json");
  fs.writeFileSync(f, JSON.stringify(out, null, 2));
  console.log("wrote", f);
  console.log(JSON.stringify(stats));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
