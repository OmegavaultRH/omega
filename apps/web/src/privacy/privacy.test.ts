import { describe, expect, it, beforeEach } from 'vitest';
import { decodeAbiParameters, getAddress, keccak256, encodeAbiParameters, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { formatReceiveCode, parseReceiveCode, shieldedExitCommitment, computeShieldedContext } from '@omega/sdk';
import { stealthKeysFromSecrets, checkStealthAddress, poseidon2 } from '@omega/crypto';
import { analyzeTypedData } from '@omega/security';
import { shieldedNetwork, NOT_DEPLOYED_REASON, DevnetPrivacySchema, type DevnetPrivacy } from './config.ts';
import { batchPhase, buildBatchIntent, buildBridgeOut, buildSendNote, buildSendStealth, buildSwap, checkRelayerJobBody, contextMatches, encodeBatchIntent, exitRagequitCalldata, newReceiveCode, parseDestination, proofRequest, ragequitCalldata, ragequitRequest, ragequitSignalsMatch, relayerJobBody, reviewFor, swapDeadline, withdrawalFor } from './actions.ts';
import { checkNote, commitmentOf, emptyContents, exitPathOf, isSpendable, newExit, newSecrets, noteId, nullifierHashOf, precommitmentOf, type Note } from './notes.ts';
import { keyRequest, viewerFromSignature } from './stealth.ts';
import { createNoteVault, exportSealedNotes, lockNoteVault, loadNoteVault, memorySealedBackend, needsBackup, noteVaultStore, setSealedBackend, unlockNoteVault, updateNotes } from './noteVault.ts';

// Synthetic addresses only.
const POOL = '0x00000000000000000000000000000000000a0011' as Address;
const POOL2 = '0x00000000000000000000000000000000000a0012' as Address;
const TOKEN = '0x00000000000000000000000000000000000a00f1' as Address;
const SEND = '0x00000000000000000000000000000000000a0021' as Address;
const SWAP = '0x00000000000000000000000000000000000a0022' as Address;
const BRIDGE = '0x00000000000000000000000000000000000a0023' as Address;
const BATCH = '0x00000000000000000000000000000000000a0024' as Address;
const ME = '0x00000000000000000000000000000000000d0001' as Address;
const RELAY = '0x00000000000000000000000000000000000c0001' as Address;

const devnet: DevnetPrivacy = {
  registry: '0x00000000000000000000000000000000000a0001',
  fromBlock: '1',
  pools: [
    { address: POOL, asset: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18, minDeposit: '10000000000000000', vettingFeeBps: 50, label: 'ETH pool A' },
    { address: POOL2, asset: TOKEN, symbol: 'dUSD', decimals: 6, minDeposit: '1000000', vettingFeeBps: 50, label: 'dUSD pool' },
  ],
  adapters: { send: SEND, swap: { address: SWAP, dexBacked: false, note: 'devnet stand-in' }, bridge: BRIDGE, batch: BATCH },
  relayer: { url: 'http://127.0.0.1:3502', token: 'devnet-token-0123456789abcdef' },
  prover: { url: 'http://127.0.0.1:3503' },
  asp: { url: 'http://127.0.0.1:3503', policy: 'devnet: approves every deposit' },
};
const net = shieldedNetwork(31337, devnet);

function note(p: Partial<Note> = {}): Note {
  const s = newSecrets();
  const label = 123456789n;
  const value = 995_000_000_000_000_000n;
  return { id: noteId(), chainId: 31337, pool: POOL, asset: '0x0000000000000000000000000000000000000000', value: value.toString(), label: label.toString(), nullifier: s.nullifier.toString(), secret: s.secret.toString(), precommitment: s.precommitment.toString(), commitment: commitmentOf(value, label, s.precommitment).toString(), leafIndex: 0, status: 'unspent', origin: { kind: 'deposit' }, depositor: ME, createdAt: 1, ...p };
}

describe('network config', () => {
  it('mainnet and testnet are honestly not deployed; the devnet comes from /devnet.json', () => {
    for (const id of [4663, 46630]) {
      const n = shieldedNetwork(id);
      expect(n.deployed).toBe(false);
      expect(n.notDeployedReason).toBe(NOT_DEPLOYED_REASON);
      expect(n.pools).toEqual([]);
    }
    expect(shieldedNetwork(4663).bridgeConfirmSeconds).toBeGreaterThan(5 * 86_400);
    expect(shieldedNetwork(4663).announcer).toBe('0x55649E01B5Df198D18D95b5cc5051630cfD45564');
    expect(shieldedNetwork(31337).deployed).toBe(false);
    expect(net.deployed).toBe(true);
    expect(net.announcer).toBe(getAddress(SEND));
  });
  it('refuses non-local service URLs in the devnet manifest', () => {
    expect(DevnetPrivacySchema.safeParse({ ...devnet, relayer: { ...devnet.relayer, url: 'https://relay.example' } }).success).toBe(false);
  });
});

describe('notes', () => {
  it('derives precommitment, commitment and nullifier hash with circomlib Poseidon', () => {
    expect(precommitmentOf(1n, 2n)).toBe(poseidon2(1n, 2n));
    const n = note();
    expect(checkNote(n)).toBeNull();
    expect(checkNote({ ...n, value: '1' })).toMatch(/commitment/);
    expect(isSpendable(n)).toBe(true);
    expect(isSpendable({ ...n, status: 'pending' })).toBe(false);
    expect(nullifierHashOf(BigInt(n.nullifier))).toBeGreaterThan(0n);
  });
  it('exit commitments match the SDK and ShieldedExit', () => {
    const e = newExit(ME, SEND);
    expect(e.commitment).toBe(shieldedExitCommitment(ME, e.salt as Hex));
    expect(e.commitment).toBe(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [ME, e.salt as Hex])));
    expect(checkNote(note({ exit: { ...e, salt: `0x${'00'.repeat(32)}` } }))).toMatch(/exit commitment/);
  });
  it('names the exit path: depositor ragequit, adapter exit (inherited by change notes), or ASP only', () => {
    const dep = note();
    expect(exitPathOf(dep).kind).toBe('ragequit');
    const act = note({ origin: { kind: 'action', action: 'swap' }, depositor: undefined, exit: newExit(ME, SWAP) });
    expect(exitPathOf(act)).toMatchObject({ kind: 'exit_ragequit', adapter: getAddress(SWAP) });
    const change = note({ origin: { kind: 'change', parent: act.id }, depositor: undefined });
    expect(exitPathOf(change, [act, change]).kind).toBe('exit_ragequit');
    expect(exitPathOf(note({ depositor: undefined })).kind).toBe('asp_only');
    expect(exitPathOf(note({ status: 'spent' })).kind).toBe('none');
  });
});

describe('exit by ragequit proof (RT2-P-07)', () => {
  it('the exit transaction carries the proof and public signals only, never the nullifier or secret', () => {
    const n = note();
    const ctx = 987654321n;
    const req = ragequitRequest(n, ctx);
    expect(req).toMatchObject({ circuit: 'ragequit_main', value: n.value, label: n.label, context: ctx.toString() });
    const pub = [n.commitment!, nullifierHashOf(BigInt(n.nullifier)).toString(), n.value, n.label!, ctx.toString()];
    expect(ragequitSignalsMatch(n, ctx, pub)).toBe(true);
    expect(ragequitSignalsMatch(n, ctx + 1n, pub)).toBe(false); // proof made for another depositor
    expect(ragequitSignalsMatch(n, ctx, [pub[0]!, pub[1]!, (BigInt(n.value) + 1n).toString(), pub[3]!, pub[4]!])).toBe(false);
    const proof = Array.from({ length: 24 }, (_, i) => String(i + 1));
    const hexWord = (x: string) => BigInt(x).toString(16).padStart(64, '0');
    for (const data of [ragequitCalldata(proof, pub), exitRagequitCalldata(getAddress(n.pool), proof, pub, `0x${'11'.repeat(32)}`)]) {
      expect(data).not.toContain(hexWord(n.nullifier));
      expect(data).not.toContain(hexWord(n.secret));
      expect(data).toContain(hexWord(n.commitment!));
    }
  });
});

describe('destinations and receive codes', () => {
  it('a receive code from this device round-trips and shows its pool', () => {
    const { code, record } = newReceiveCode(net, net.pools[0]!, ME);
    expect(code.startsWith('omega-rc2:31337:')).toBe(true);
    expect(parseReceiveCode(code).exitCommitment).toBe(record.exit.commitment);
    expect(record.exit.commitment).toBe(shieldedExitCommitment(ME, record.exit.salt as Hex));
    const d = parseDestination(code, { net, sourceAsset: '0x0000000000000000000000000000000000000000' });
    expect(d).toMatchObject({ kind: 'receive_code', problems: [] });
    expect(d.kind === 'receive_code' && d.pool?.label).toBe('ETH pool A');
  });
  it('flags wrong chain, unknown pool, asset mismatch, reused codes and rc1', () => {
    const { code, record } = newReceiveCode(net, net.pools[0]!, ME);
    const rc = parseReceiveCode(code);
    const other = formatReceiveCode({ ...rc, chainId: 4663 });
    expect((parseDestination(other, { net }) as { problems: string[] }).problems[0]).toMatch(/chain 4663/);
    const unknown = formatReceiveCode({ ...rc, pool: '0x00000000000000000000000000000000000b0b0b' });
    expect((parseDestination(unknown, { net }) as { problems: string[] }).problems[0]).toMatch(/not a known OMEGA privacy pool/);
    expect((parseDestination(code, { net, sourceAsset: TOKEN }) as { problems: string[] }).problems[0]).toMatch(/keeps the asset/);
    expect((parseDestination(code, { net, ownCodes: [{ ...record, status: 'received' }] }) as { problems: string[] }).problems[0]).toMatch(/already paid/);
    expect(parseDestination('omega-rc1:31337:0x00', { net })).toMatchObject({ kind: 'invalid' });
    expect(parseDestination('omega-rc2:garbage', { net })).toMatchObject({ kind: 'invalid' });
    expect(parseDestination('', { net })).toMatchObject({ kind: 'invalid' });
  });
  it('parses stealth meta-addresses and plain accounts (registry lookup)', () => {
    const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(7), new Uint8Array(32).fill(9));
    expect(parseDestination(`st:eth:${keys.stealthMetaAddress}`, { net })).toMatchObject({ kind: 'stealth_meta', metaAddress: keys.stealthMetaAddress });
    expect(parseDestination('st:eth:0x1234', { net })).toMatchObject({ kind: 'invalid' });
    expect(parseDestination(ME, { net })).toMatchObject({ kind: 'stealth_registrant', account: getAddress(ME) });
  });
});

describe('action builders', () => {
  const now = 1_800_000_000n;
  it('swap: protected minimum, ≤ 1 h deadline, exit commitment and fresh output secrets', () => {
    const n = note();
    const a = buildSwap({ net, note: n, amount: 5n * 10n ** 17n, outputPool: net.pools[1]!, minAmountOut: 1_000n, deadline: swapDeadline(now, 20), poolFee: 500, exitOwner: ME, now });
    expect(a.adapter).toBe(getAddress(SWAP));
    const [t] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'router', type: 'address' }, { name: 'poolFee', type: 'uint24' }, { name: 'minAmountOut', type: 'uint256' }, { name: 'deadline', type: 'uint64' }, { name: 'outputPool', type: 'address' }, { name: 'outputPrecommitment', type: 'uint256' }, { name: 'exitCommitment', type: 'bytes32' }, { name: 'maxFeeBps', type: 'uint16' }] }], a.data);
    expect(t.outputPrecommitment).toBe(a.output!.secrets.precommitment);
    expect(t.exitCommitment).toBe(a.output!.exit.commitment);
    expect(t.minAmountOut).toBe(1_000n);
    expect(t.maxFeeBps).toBe(50); // Omega private swap fee cap bound by the proof (approved starting rate)
    expect(a.maxFeeBps).toBe(50);
    expect(() => buildSwap({ net, note: n, amount: 1n, outputPool: net.pools[1]!, minAmountOut: 0n, deadline: now + 60n, poolFee: 500, exitOwner: ME, now })).toThrow(/minAmountOut/);
    expect(() => swapDeadline(now, 61)).toThrow(/1 hour/);
    expect(() => swapDeadline(now, 4)).toThrow(/5 minutes/);
    expect(swapDeadline(now, 5)).toBe(now + 300n);
    expect(() => buildSwap({ net, note: n, amount: 10n ** 19n, outputPool: net.pools[1]!, minAmountOut: 1n, deadline: now + 60n, poolFee: 500, exitOwner: ME, now })).toThrow(/larger than the note/);
    expect(() => buildSwap({ net, note: n, amount: 1n, outputPool: net.pools[0]!, minAmountOut: 1n, deadline: now + 60n, poolFee: 500, exitOwner: ME, now })).toThrow(/same asset/);
    expect(() => buildSwap({ net: shieldedNetwork(4663), note: n, amount: 1n, outputPool: net.pools[1]!, minAmountOut: 1n, deadline: now + 60n, poolFee: 500, exitOwner: ME, now })).toThrow(/No shielded swap adapter/);
  });
  it('send in note mode and stealth mode', () => {
    const n = note();
    const { code } = newReceiveCode(net, net.pools[0]!, ME);
    const d = parseDestination(code, { net }) as Extract<ReturnType<typeof parseDestination>, { kind: 'receive_code' }>;
    const a = buildSendNote({ net, note: n, amount: 10n ** 17n, dest: d });
    expect(a.kind).toBe('send_note');
    const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(3), new Uint8Array(32).fill(4));
    const s = buildSendStealth({ net, note: n, amount: 10n ** 17n, metaAddress: keys.stealthMetaAddress });
    expect(checkStealthAddress({ schemeId: 1n, stealthAddress: s.stealth!.address, ephemeralPubKey: s.stealth!.ephemeralPublicKey, metadata: `0x${s.stealth!.viewTag.toString(16).padStart(2, '0')}` }, { viewingKey: keys.viewingKey, spendingPublicKey: keys.spendingPublicKey })).toBe(true);
  });
  it('bridge out and batch intents', () => {
    const b = buildBridgeOut({ net, note: note(), amount: 10n ** 17n, l1Recipient: '0x00000000000000000000000000000000000e0001' });
    expect(b.l1Recipient).toBe('0x00000000000000000000000000000000000E0001');
    expect(() => buildBridgeOut({ net, note: note(), amount: 1n, l1Recipient: 'nope' })).toThrow(/address/);
    expect(() => buildBatchIntent({ net, note: note(), amount: 1n, outputPool: net.pools[1]!, minAmountOut: 1n, epoch: 5n, poolFee: 500, exitOwner: ME })).toThrow(/ERC-20 pools only/);
    const tn = note({ pool: POOL2, asset: TOKEN, value: '5000000' });
    const i = buildBatchIntent({ net, note: tn, amount: 5_000_000n, outputPool: net.pools[0]!, minAmountOut: 10n, epoch: 5n, poolFee: 500, exitOwner: ME });
    const [d] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'epoch', type: 'uint64' }, { name: 'router', type: 'address' }, { name: 'poolFee', type: 'uint24' }, { name: 'outputPool', type: 'address' }, { name: 'minAmountOut', type: 'uint256' }, { name: 'outputPrecommitment', type: 'uint256' }, { name: 'refundPrecommitment', type: 'uint256' }, { name: 'exitCommitment', type: 'bytes32' }] }], i.data);
    expect(d.epoch).toBe(5n);
    expect(d.refundPrecommitment).toBe(i.refund!.secrets.precommitment);
    expect(() => encodeBatchIntent({ epoch: 1n, router: SWAP, poolFee: 500, outputPool: POOL, minAmountOut: 1n, outputPrecommitment: 5n, refundPrecommitment: 5n, exitCommitment: `0x${'11'.repeat(32)}` })).toThrow(/differ/);
  });
  it('batch phases follow execute / refundExpired timing', () => {
    const base = { epoch: 10n, epochLength: 600n, refundDelay: 1200n, exists: true, executed: false };
    expect(batchPhase({ ...base, nowS: 6_000n })).toBe('open');
    expect(batchPhase({ ...base, nowS: 6_600n })).toBe('awaiting_execution');
    expect(batchPhase({ ...base, nowS: 7_800n })).toBe('refundable');
    expect(batchPhase({ ...base, nowS: 7_800n, executed: true })).toBe('executed');
    expect(batchPhase({ ...base, nowS: 1n, exists: false })).toBe('not_started');
  });
});

describe('review data', () => {
  it('lists what becomes public, what stays unlinked and the limits, for every action', () => {
    const n = note();
    const now = 1_800_000_000n;
    const swap = buildSwap({ net, note: n, amount: 10n ** 17n, outputPool: net.pools[1]!, minAmountOut: 1_000n, deadline: now + 600n, poolFee: 500, exitOwner: ME, now });
    const r = reviewFor(swap, { source: net.pools[0]!, relayFee: 10n ** 15n, relayer: RELAY, anonymitySet: 3, output: net.pools[1]! });
    expect(r.publicRows.map((x) => x.label)).toEqual(expect.arrayContaining(['Paid from pool', 'Taken from the pool', 'Relayer fee', 'Swap', 'Minimum received', 'New private money']));
    expect(r.unlinkedRows.find((x) => x.label === 'Which deposit paid')?.value).toMatch(/3 notes/);
    expect(r.limits.join(' ')).toMatch(/Amounts are public/);
    expect(r.limits.join(' ')).toMatch(/Timing is public/);
    expect(r.limits.join(' ')).toMatch(/IP address/);
    const bridge = buildBridgeOut({ net, note: n, amount: 10n ** 17n, l1Recipient: ME });
    expect(reviewFor(bridge, { source: net.pools[0]!, relayFee: 0n, relayer: RELAY, bridgeConfirmSeconds: 6.4 * 86_400 }).limits[0]).toMatch(/challenge period \(about 6 days\)/);
    // No marketing words.
    const all = JSON.stringify([r, reviewFor(bridge, { source: net.pools[0]!, relayFee: 0n, relayer: RELAY })]);
    expect(all).not.toMatch(/anonymous|untraceable|invisible|quantum-proof/i);
  });
});

describe('proof and relayer requests', () => {
  it('builds the prover input from the tree and refuses unapproved or misplaced notes', () => {
    const n = note();
    const leaves = [BigInt(n.commitment!), 99n];
    const ch = newSecrets();
    const req = proofRequest({ note: n, leaves, aspLabels: [BigInt(n.label!)], withdrawn: BigInt(n.value), context: 5n, change: ch });
    expect(req.skipChange).toBe(true);
    expect(proofRequest({ note: n, leaves, aspLabels: [BigInt(n.label!)], withdrawn: 1n, context: 5n, change: ch }).skipChange).toBe(false);
    expect(() => proofRequest({ note: n, leaves, aspLabels: [], withdrawn: 1n, context: 5n, change: ch })).toThrow(/ASP/);
    expect(() => proofRequest({ note: n, leaves: [1n], aspLabels: [BigInt(n.label!)], withdrawn: 1n, context: 5n, change: ch })).toThrow(/recorded leaf/);
  });
  it('relayer body mirrors the relayer schema and binds the context', () => {
    const n = note();
    const { code } = newReceiveCode(net, net.pools[0]!, ME);
    const a = buildSendNote({ net, note: n, amount: 10n ** 17n, dest: parseDestination(code, { net }) as never });
    const w = withdrawalFor(a, { processor: RELAY, feeRecipient: RELAY, fee: 10n ** 15n });
    expect(() => withdrawalFor(a, { processor: RELAY, feeRecipient: RELAY, fee: 10n ** 17n })).toThrow(/relay fee/);
    const scope = 42n;
    const ctxv = computeShieldedContext(31337, POOL, scope, w);
    const pub = ['0', '1', a.withdrawn.toString(), '3', '4', ctxv.toString()];
    expect(contextMatches(31337, POOL, scope, w, pub)).toBe(true);
    expect(contextMatches(31337, POOL, scope, { ...w, relayFee: 1n }, pub)).toBe(false);
    const body = relayerJobBody({ chainId: 31337, pool: POOL, w, proof: Array.from({ length: 24 }, (_, i) => String(i + 1)), publicSignals: pub, quoteId: '7c6a4a4e-8e0e-4c41-9d3a-3f8c2b1d0e9f' });
    expect(body.withdrawal.relayFee).toBe('1000000000000000');
    expect(JSON.stringify(body)).not.toMatch(new RegExp(n.secret));
    expect(checkRelayerJobBody({ ...body, publicSignals: ['1', '2', '3', '4', '5', 'x'] })).toHaveLength(1);
    expect(checkRelayerJobBody({ ...body, proof: body.proof.slice(0, 8) })).toHaveLength(1);
    expect(() => relayerJobBody({ chainId: 31337, pool: POOL, w, proof: ['1', '2'], publicSignals: pub })).toThrow(/24 decimal/);
  });
});

describe('stealth key request', () => {
  const pk = `0x${'5e'.repeat(32)}` as Hex; // synthetic key
  const acct = privateKeyToAccount(pk);
  it('only OMEGA’s own screen marks the request as its own; the same message elsewhere is critical', () => {
    const r = keyRequest(acct.address, 4663, 1);
    expect(r.analysis.verdict).toBe('no_known_risk');
    expect(r.analysis.findings[0]!.title).toBe('Creates your stealth keys');
    const td = JSON.parse(r.json);
    expect(td.types.EIP712Domain).toBeDefined();
    const elsewhere = analyzeTypedData({ ...td, message: { ...td.message, schemeId: BigInt(td.message.schemeId), keyVersion: BigInt(td.message.keyVersion) } }, { chainId: 4663, now: 1 });
    expect(elsewhere.findings[0]!.severity).toBe('critical');
  });
  it('keeps only the viewing half after deriving the keys from a real signature', async () => {
    const td = JSON.parse(keyRequest(acct.address, 4663).json);
    const { EIP712Domain: _d, ...types } = td.types;
    void _d;
    const sig = await acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    const v = await viewerFromSignature(acct.address, sig, 5);
    expect(v.metaAddress).toMatch(/^0x[0-9a-f]{132}$/);
    expect(Object.keys(v)).not.toContain('spendingKey');
    await expect(viewerFromSignature(ME, sig)).rejects.toThrow();
  });
});

describe('note vault (sealed)', () => {
  beforeEach(() => setSealedBackend(memorySealedBackend(), { kind: 'scrypt', log2N: 10, r: 8, p: 1 }));
  it('creates, locks, unlocks, updates and exports only ciphertext', async () => {
    await loadNoteVault();
    expect(noteVaultStore.get().status).toBe('none');
    await createNoteVault('a long passphrase', 1);
    const n = note();
    await updateNotes((c) => ({ ...c, notes: [n] }), 2);
    const st = noteVaultStore.get();
    expect(st.status === 'unlocked' && needsBackup(st.contents)).toBe(true);
    const sealed = await exportSealedNotes();
    expect(sealed).not.toContain(n.secret);
    lockNoteVault();
    await expect(updateNotes((c) => c)).rejects.toThrow(/Unlock/);
    await expect(unlockNoteVault('wrong passphrase!')).rejects.toThrow();
    await unlockNoteVault('a long passphrase');
    const after = noteVaultStore.get();
    expect(after.status === 'unlocked' && after.contents.notes[0]!.secret).toBe(n.secret);
    await updateNotes((c) => ({ ...c, backedUpAt: 9 }), 9);
    const b = noteVaultStore.get();
    expect(b.status === 'unlocked' && needsBackup(b.contents)).toBe(false);
    expect(emptyContents(0).notes).toEqual([]);
  });
});
