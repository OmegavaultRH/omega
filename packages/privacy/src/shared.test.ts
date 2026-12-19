import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, getAddress, type AbiEvent, type Address, type Hex } from 'viem';
import type { ReadClient } from '@omega/chain';
import { POOL_ABI } from './actions.ts';
import { remoteKeysBase, sha256Hex } from './keys.ts';
import { memorySealedBackend, NoteVault } from './noteVault.ts';
import { commitmentOf, emptyContents, newSecrets, nullifierHashOf, secretsRecord, type Note, type VaultContents } from './notes.ts';
import { reconcileSpent, refreshIncoming } from './pipeline.ts';
import { proveInWorker, ProverError } from './prover.ts';
import { runProveJob, type PlonkApi } from './proverWorker.ts';
import { privacyRuntime, setPrivacyRuntime } from './runtime.ts';
import { shieldedNetwork } from './config.ts';
import type { ProveMsg } from './prover.ts';

const FAST_KDF = { kind: 'scrypt', log2N: 10, r: 8, p: 1 } as const;
const POOL: Address = getAddress('0x1000000000000000000000000000000000000001');
const ME: Address = getAddress('0x2000000000000000000000000000000000000002');
const TX: Hex = `0x${'ab'.repeat(32)}`;

describe('remoteKeysBase', () => {
  it('accepts https (and local http) and normalises the trailing slash', () => {
    expect(remoteKeysBase('https://app.omegavault.tech/privacy/keys')).toBe('https://app.omegavault.tech/privacy/keys/');
    expect(remoteKeysBase('http://127.0.0.1:5173/privacy/keys/')).toBe('http://127.0.0.1:5173/privacy/keys/');
  });
  it('refuses plain http, credentials, queries, fragments and garbage', () => {
    for (const bad of ['http://evil.example/keys/', 'https://u:p@app.omegavault.tech/keys/', 'https://app.omegavault.tech/keys/?x=1', 'https://app.omegavault.tech/keys/#a', 'javascript:alert(1)', 'not a url']) expect(remoteKeysBase(bad)).toBeNull();
  });
});

describe('NoteVault', () => {
  it('restores a sealed backup only with its passphrase, and refuses a wrong one without touching the file', async () => {
    const a = memorySealedBackend();
    const va = new NoteVault(() => a, undefined, () => FAST_KDF);
    await va.create('correct horse battery', 1);
    await va.update((c) => ({ ...c, receiveCodes: [] }), 2);
    const sealed = await va.exportSealed();

    const b = memorySealedBackend();
    await b.put('existing-file-stays');
    const vb = new NoteVault(() => b, undefined, () => FAST_KDF);
    await expect(vb.restore(sealed, 'wrong passphrase')).rejects.toThrow();
    expect(await b.get()).toBe('existing-file-stays');
    await vb.restore(sealed, 'correct horse battery');
    expect(await b.get()).toBe(sealed);
    expect(vb.store.get().status).toBe('unlocked');
  });
});

describe('NoteVault.load racing create', () => {
  it('a load that read the file before create finished does not lock the new, open notes', async () => {
    const inner = memorySealedBackend();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let slow = false;
    const backend = { ...inner, get: async () => { const v = await inner.get(); if (slow) { slow = false; await gate; } return v; } };
    const v = new NoteVault(() => backend, undefined, () => FAST_KDF);
    await v.load();
    await v.create('correct horse battery', 1);
    slow = true;
    // A page remount starts a load; the file read finishes late, after the notes were opened.
    (v as unknown as { session: unknown }).session = null;
    const sess = v.store.get();
    expect(sess.status).toBe('unlocked');
    const pending = v.load();
    await v.unlock('correct horse battery');
    release();
    await pending;
    expect(v.store.get().status).toBe('unlocked');
  });
});

describe('runtime', () => {
  it('refuses to prove when the app set up no proving worker', async () => {
    setPrivacyRuntime({ proverWorker: null });
    expect(privacyRuntime().proverWorker).toBeNull();
    const keys = { base: 'https://x/', manifestSha256: '0'.repeat(64), manifest: { circuits: { withdraw_main: { wasm: { file: 'a', sha256: '1' }, zkey: { file: 'b', sha256: '2' }, vkey: { file: 'c', sha256: '3' } } } } } as never;
    await expect(proveInWorker(keys, 'withdraw_main', {})).rejects.toBeInstanceOf(ProverError);
  });
});

describe('runProveJob (the prover worker body)', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const files = async () => {
    const w = bytes('wasm'), z = bytes('zkey'), v = bytes('{"vk":1}');
    return { w, z, v, job: { circuit: 'withdraw_main' as const, input: { a: '1' }, threads: 1, files: { wasm: { url: 'https://k/w', sha256: await sha256Hex(w) }, zkey: { url: 'https://k/z', sha256: await sha256Hex(z) }, vkey: { url: 'https://k/v', sha256: await sha256Hex(v) } } } };
  };
  const fetchOf = (m: Record<string, Uint8Array>) => (async (u: string) => new Response(m[u] as BodyInit)) as unknown as typeof fetch;
  const proof = { A: ['1', '2'], B: ['3', '4'], C: ['5', '6'], Z: ['7', '8'], T1: ['9', '10'], T2: ['11', '12'], T3: ['13', '14'], Wxi: ['15', '16'], Wxiw: ['17', '18'], eval_a: '19', eval_b: '20', eval_c: '21', eval_s1: '22', eval_s2: '23', eval_zw: '24' };

  it('downloads the pinned files, proves, verifies against the pinned key and posts the proof', async () => {
    const f = await files();
    const msgs: ProveMsg[] = [];
    let verifiedWith: unknown;
    const plonk: PlonkApi = { fullProve: async () => ({ proof, publicSignals: ['5', '6'] }), verify: async (vk) => ((verifiedWith = vk), true) };
    await runProveJob(f.job, { plonk, setupCurve: async () => undefined, fetchFn: fetchOf({ 'https://k/w': f.w, 'https://k/z': f.z, 'https://k/v': f.v }) }, (m) => msgs.push(m));
    expect(verifiedWith).toEqual({ vk: 1 });
    const done = msgs.at(-1)!;
    expect(done.t).toBe('proved');
    if (done.t === 'proved') {
      expect(done.publicSignals).toEqual(['5', '6']);
      expect(done.proof).toHaveLength(24);
    }
  });

  it('never uses a file whose hash differs from the pin, and reports a proof that does not verify', async () => {
    const f = await files();
    const msgs: ProveMsg[] = [];
    let proved = false;
    const plonk: PlonkApi = { fullProve: async () => ((proved = true), { proof, publicSignals: [] }), verify: async () => true };
    await runProveJob(f.job, { plonk, setupCurve: async () => undefined, fetchFn: fetchOf({ 'https://k/w': bytes('swapped'), 'https://k/z': f.z, 'https://k/v': f.v }) }, (m) => msgs.push(m));
    expect(proved).toBe(false);
    expect(msgs.at(-1)).toMatchObject({ t: 'error', message: expect.stringMatching(/pinned fingerprint/) });

    const msgs2: ProveMsg[] = [];
    await runProveJob(f.job, { plonk: { ...plonk, verify: async () => false }, setupCurve: async () => undefined, fetchFn: fetchOf({ 'https://k/w': f.w, 'https://k/z': f.z, 'https://k/v': f.v }) }, (m) => msgs2.push(m));
    expect(msgs2.at(-1)).toMatchObject({ t: 'error', message: expect.stringMatching(/did not verify/) });
  });
});

// ---------------------------------------------------------------------------------------------------- chain catch-up
type Ev = { eventName: 'Deposited' | 'Withdrawn' | 'Ragequit'; args: Record<string, unknown> };
function log(e: Ev) {
  const ev = POOL_ABI.find((x) => x.type === 'event' && x.name === e.eventName)! as unknown as AbiEvent;
  const indexed = Object.fromEntries(ev.inputs.filter((i) => i.indexed).map((i) => [i.name, e.args[i.name!]]));
  const topics = encodeEventTopics({ abi: [ev], eventName: e.eventName, args: indexed } as never);
  const rest = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(rest, rest.map((i) => e.args[i.name!]) as never);
  return { address: POOL, topics, data, transactionHash: TX, blockNumber: 5n, logIndex: 0 };
}
function fakeRc(logs: ReturnType<typeof log>[], spent: Set<bigint> = new Set()): ReadClient {
  return {
    chain: { id: 31337 },
    client: {
      getBlockNumber: async () => 10n,
      getLogs: async () => logs,
      readContract: async (a: { functionName: string; args: [bigint] }) => (a.functionName === 'spentNullifiers' ? spent.has(a.args[0]) : 0n),
    },
  } as unknown as ReadClient;
}
const net = { ...shieldedNetwork(31337), deployed: true, fromBlock: 0n };
const holder = (c: VaultContents) => {
  let cur = c;
  return { get: () => cur, save: async (f: (x: VaultContents) => VaultContents) => void (cur = f(cur)) };
};
function note(extra: Partial<Note>): Note {
  const s = newSecrets();
  return { id: `n_${Math.random().toString(16).slice(2, 18).padEnd(16, '0')}`, chainId: 31337, pool: POOL, asset: '0x0000000000000000000000000000000000000000', value: '1000', ...secretsRecord(s), status: 'unspent', origin: { kind: 'deposit' }, createdAt: 1, ...extra } as Note;
}

describe('refreshIncoming', () => {
  it('lands a pending deposit from its Deposited event (the page that sent it may have closed)', async () => {
    const n = note({ status: 'pending', value: '990' });
    const h = holder({ ...emptyContents(1), notes: [n] });
    const rc = fakeRc([log({ eventName: 'Deposited', args: { depositor: ME, commitment: 77n, label: 5n, value: 997n, precommitment: BigInt(n.precommitment), leafIndex: 3, root: 1n } })]);
    expect(await refreshIncoming(rc, net, h.get(), h.save)).toBe(1);
    expect(h.get().notes[0]).toMatchObject({ status: 'unspent', value: '997', label: '5', commitment: '77', leafIndex: 3, origin: { kind: 'deposit', txHash: TX } });
  });
});

describe('reconcileSpent', () => {
  it('marks a note spent on chain and gives its change note the leaf only when the commitment matches', async () => {
    const parent = note({ label: '9', commitment: '1', leafIndex: 0, value: '1000' });
    const cs = newSecrets();
    const change = { ...note({ status: 'pending', value: '400', label: '9', origin: { kind: 'change', parent: parent.id, action: 'withdraw' } }), ...secretsRecord(cs) } as Note;
    const newCommitment = commitmentOf(400n, 9n, cs.precommitment);
    const nh = nullifierHashOf(BigInt(parent.nullifier));
    const ok = holder({ ...emptyContents(1), notes: [parent, change] });
    const rc = fakeRc([log({ eventName: 'Withdrawn', args: { processor: ME, recipient: ME, withdrawnValue: 600n, relayFee: 0n, nullifierHash: nh, newCommitment, leafIndex: 7, root: 1n } })], new Set([nh]));
    expect(await reconcileSpent(rc, net, ok.get(), ok.save)).toBe(2);
    expect(ok.get().notes[0]).toMatchObject({ status: 'spent', spentBy: { txHash: TX, action: 'withdraw' } });
    expect(ok.get().notes[1]).toMatchObject({ status: 'unspent', leafIndex: 7, commitment: newCommitment.toString() });

    const bad = holder({ ...emptyContents(1), notes: [parent, change] });
    const rc2 = fakeRc([log({ eventName: 'Withdrawn', args: { processor: ME, recipient: ME, withdrawnValue: 600n, relayFee: 0n, nullifierHash: nh, newCommitment: 12345n, leafIndex: 7, root: 1n } })], new Set([nh]));
    expect(await reconcileSpent(rc2, net, bad.get(), bad.save)).toBe(1);
    expect(bad.get().notes[1]!.status).toBe('pending');
  });

  it('records an emergency exit as exited, and leaves notes alone that are not spent on chain', async () => {
    const n = note({ label: '9', commitment: '1', leafIndex: 0 });
    const other = note({ label: '8', commitment: '2', leafIndex: 1 });
    const nh = nullifierHashOf(BigInt(n.nullifier));
    const h = holder({ ...emptyContents(1), notes: [n, other] });
    const rc = fakeRc([log({ eventName: 'Ragequit', args: { depositor: ME, label: 9n, commitment: 1n, value: 1000n, nullifierHash: nh } })], new Set([nh]));
    expect(await reconcileSpent(rc, net, h.get(), h.save)).toBe(1);
    expect(h.get().notes[0]).toMatchObject({ status: 'exited', spentBy: { action: 'ragequit' } });
    expect(h.get().notes[1]!.status).toBe('unspent');
  });
});
