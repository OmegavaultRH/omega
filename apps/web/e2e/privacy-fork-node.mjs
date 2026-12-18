// Node side of the privacy fork E2E (LOCAL anvil fork only; synthetic accounts). Uses the WEB APP'S OWN privacy modules
// (apps/web/src/privacy/*.ts: note maths, request builders, proof inputs, quantum signatures) and snarkjs with the same
// pinned PLONK key files the app serves, so what is sent here is exactly what the app builds:
//  - seeds notes by depositing from the synthetic wallet and writes them into an encrypted notes backup (.omgs) that the
//    test restores in the app (the app's "Restore from backup file");
//  - finishes the wallet-signed steps (self-relayed withdrawal, ragequit, quantum withdrawal) that the app's write gate
//    keeps closed on Robinhood Chain today (see the report), building them with the app's builders.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { decodeEventLog, encodeFunctionData, getAddress, parseAbi } from 'viem';
import { rpc, send, call } from './omega-exec.mjs';

const SRC = new URL('../src/privacy/', import.meta.url);
const mod = (f) => import(new URL(f, SRC).href);
const [A, N, Q, P, M] = await Promise.all([mod('actions.ts'), mod('notes.ts'), mod('quantum.ts'), mod('prover.ts'), mod('merkle.ts')]);
const crypto = await import('@omega/crypto');
const sdk = await import('@omega/sdk');

const POOL = parseAbi([
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'function SCOPE() view returns (uint256)',
  'function aspRoot() view returns (uint256)',
  'function ragequitContext(address depositor) view returns (uint256)',
]);
const ERC20 = parseAbi(['function approve(address,uint256) returns (bool)']);
const ZERO = '0x0000000000000000000000000000000000000000';

/** Deposit from `from` with fresh note secrets made by the app's notes.ts (quantum: one-time ML-DSA key, quantum.ts). */
export async function depositNote(url, { from, pool, asset, amount, quantum = false, chainId = 4663 }) {
  const base = N.newSecrets();
  const seed = quantum ? Q.newPqSeed() : null;
  const s = seed ? { ...base, precommitment: Q.quantumPrecommitment(base.nullifier, base.secret, Q.authKeyHashOfSeed(seed)) } : base;
  if (asset !== ZERO) await send(url, from, asset, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [pool, amount] }));
  const data = encodeFunctionData({ abi: A.POOL_ABI, functionName: 'deposit', args: [asset, amount, s.precommitment] });
  const r = await send(url, from, pool, data, asset === ZERO ? amount : 0n);
  let ev = null;
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== pool.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: POOL, data: l.data, topics: l.topics });
      if (e.eventName === 'Deposited' && e.args.precommitment === s.precommitment) ev = e.args;
    } catch {}
  }
  if (!ev) throw new Error('Deposited event not found');
  const note = { id: N.noteId(), chainId, pool: getAddress(pool), asset: getAddress(asset), value: ev.value.toString(), label: ev.label.toString(), ...N.secretsRecord(s), commitment: ev.commitment.toString(), leafIndex: Number(ev.leafIndex), status: 'unspent', origin: { kind: 'deposit', txHash: r.transactionHash }, depositor: getAddress(from), ...(seed ? { pq: { seed } } : {}), createdAt: Date.now() };
  const bad = N.checkNote(note);
  if (bad) throw new Error(`note check: ${bad}`);
  return { note, gross: amount, fee: amount - ev.value, txHash: r.transactionHash };
}

/** The app's encrypted notes file (OMGS, Argon2id + XChaCha20-Poly1305), as its backup download would hold it. */
export function sealedBackup(notes, passphrase) {
  const contents = N.VaultContentsSchema.parse({ ...N.emptyContents(Date.now()), notes });
  const session = crypto.createSealSession(passphrase);
  try {
    return crypto.toBase64Url(crypto.sealJson(session, contents));
  } finally {
    crypto.closeSealSession(session);
  }
}

async function poolLeaves(url, pool, fromBlock) {
  const logs = await rpc(url, 'eth_getLogs', [{ address: pool, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: 'latest' }]);
  const byIndex = new Map();
  for (const l of logs) {
    let e;
    try {
      e = decodeEventLog({ abi: POOL, data: l.data, topics: l.topics });
    } catch {
      continue;
    }
    if (e.eventName === 'Deposited') byIndex.set(Number(e.args.leafIndex), e.args.commitment);
    if (e.eventName === 'Withdrawn' && e.args.newCommitment !== 0n) byIndex.set(Number(e.args.leafIndex), e.args.newCommitment);
  }
  return [...Array(byIndex.size).keys()].map((i) => byIndex.get(i));
}

async function aspLabelsFor(url, relayerUrl, pool) {
  const j = await fetch(`${relayerUrl}/v1/asp?pool=${pool}`).then((r) => r.json());
  const labels = j.labels.map(BigInt);
  const onchain = await call(url, pool, POOL, 'aspRoot');
  if (M.merkleRoot(labels) !== onchain) throw new Error('ASP list does not match the on-chain root yet');
  return labels;
}

let snarkjs = null;
async function proveNode(keysDir, manifest, circuit, input) {
  snarkjs ??= await import('snarkjs');
  const c = manifest.circuits[circuit];
  const rd = (f) => new Uint8Array(readFileSync(path.join(keysDir, f.file)));
  const { proof, publicSignals } = await snarkjs.plonk.fullProve(input, { type: 'mem', data: rd(c.wasm) }, { type: 'mem', data: rd(c.zkey) });
  const vkey = JSON.parse(readFileSync(path.join(keysDir, c.vkey.file), 'utf8'));
  if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error('node proof did not verify');
  const cd = (await snarkjs.plonk.exportSolidityCallData(proof, publicSignals)).replace('][', '],[');
  const [pr, pub] = JSON.parse('[' + cd + ']');
  const d = (x) => BigInt(x).toString();
  return { proof: pr.map(d), publicSignals: pub.map(d) };
}

/**
 * A self-relayed withdrawal exactly as the app builds it (actions.ts buildWithdraw + withdrawalFor with processor = the
 * sender and relay fee 0, proofRequest, prover.ts withdrawInput; quantum: withdraw_pq_main + quantum.ts signAuth), sent
 * by `from`. Returns the receipt.
 */
export async function selfRelayWithdraw(url, { from, note, recipient, amount, relayerUrl, keysDir, manifest, fromBlock, poolInfo, chainId = 4663 }) {
  const net = { chainId, pools: [poolInfo] };
  const built = A.buildWithdraw({ net, note, amount, recipient });
  const w = A.withdrawalFor(built, { processor: from, feeRecipient: from, fee: 0n });
  const scope = await call(url, note.pool, POOL, 'SCOPE');
  const ctx = sdk.computeShieldedContext(chainId, getAddress(note.pool), scope, w);
  const leaves = await poolLeaves(url, note.pool, fromBlock);
  const labels = await aspLabelsFor(url, relayerUrl, note.pool);
  const quantum = !!note.pq;
  const changeSeed = quantum ? Q.newPqSeed() : null;
  const base = N.newSecrets();
  const change = changeSeed ? { ...base, precommitment: Q.quantumPrecommitment(base.nullifier, base.secret, Q.authKeyHashOfSeed(changeSeed)) } : base;
  const req = A.proofRequest({ note, leaves, aspLabels: labels, withdrawn: amount, context: ctx, change, ...(quantum ? { pq: { authKeyHash: Q.authKeyHashOfSeed(note.pq.seed), newAuthKeyHash: Q.authKeyHashOfSeed(changeSeed) } } : {}) });
  const r = await proveNode(keysDir, manifest, req.circuit, P.withdrawInput(req));
  if (!A.contextMatches(chainId, getAddress(note.pool), scope, w, r.publicSignals)) throw new Error('context mismatch');
  const data = quantum ? Q.quantumWithdrawCalldata(w, r.proof, r.publicSignals, Q.signAuth(note.pq.seed, Q.withdrawAuthMessage(chainId, getAddress(note.pool), scope, r.publicSignals))) : A.withdrawCalldata(w, r.proof, r.publicSignals);
  return sendBig(url, from, note.pool, data);
}

/** Ragequit exactly as the app builds it (classical: ragequit proof bound to the depositor; quantum: ML-DSA signed). */
export async function ragequitNote(url, { from, note, keysDir, manifest, chainId = 4663 }) {
  let data;
  if (note.pq) {
    const scope = await call(url, note.pool, POOL, 'SCOPE');
    const nh = N.nullifierHashOf(BigInt(note.nullifier));
    const auth = Q.signAuth(note.pq.seed, Q.ragequitAuthMessage(chainId, getAddress(note.pool), scope, BigInt(note.value), BigInt(note.label), nh, getAddress(from)));
    data = Q.quantumRagequitCalldata({ value: BigInt(note.value), label: BigInt(note.label), nullifier: BigInt(note.nullifier), secret: BigInt(note.secret) }, auth);
  } else {
    const context = await call(url, note.pool, POOL, 'ragequitContext', [getAddress(from)]);
    const req = A.ragequitRequest(note, context);
    const r = await proveNode(keysDir, manifest, 'ragequit_main', P.ragequitInput(req));
    if (!A.ragequitSignalsMatch(note, context, r.publicSignals)) throw new Error('ragequit signals mismatch');
    data = A.ragequitCalldata(r.proof, r.publicSignals);
  }
  return sendBig(url, from, note.pool, data);
}

/** eth_sendTransaction with a large gas limit (the ML-DSA verifier needs more than omega-exec's default). */
async function sendBig(url, from, to, data) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, gas: '0x' + (25_000_000).toString(16) }]);
  for (let i = 0; i < 300; i++) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('no receipt');
}

export const nodeModules = { A, N, Q, P, M };
