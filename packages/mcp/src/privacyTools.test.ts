/** Privacy withdrawal tools (fake chain, fake prover): notes file handling, ragequit for accounts and agent wallets, private withdrawal requests. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, parseAbi, type Address, type Hex } from 'viem';
import { agentWalletFactoryV2For } from './agentWallet.ts';
import { createSealSession, sealJson, toBase64Url } from '@omega/crypto';
import { commitmentOf, computeShieldedContext, emptyContents, livePrivacyStatic, merkleRoot, newSecrets, noteId, nullifierHashOf, POOL_ABI, secretsRecord, type Note } from '@omega/privacy';
import { createPrivacyTools, localProver, readNotesFile, type ProveFn } from './privacyTools.ts';
import { PRIVACY_TOOL_DEFINITIONS } from './privacyDefinitions.ts';

const st = livePrivacyStatic(4663)!;
const POOL = st.pools.find((p) => p.key === 'privacyPoolEth')!.address;
const QPOOL = st.pools.find((p) => p.key === 'quantumPoolEth')!.address;
const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const EOA = getAddress('0x5555555555555555555555555555555555555555');
const WALLET = getAddress('0x3333333333333333333333333333333333333333');
const RECIPIENT = getAddress('0x7777777777777777777777777777777777777777');
const RELAY_PROC = getAddress('0x8888888888888888888888888888888888888888');
const FACTORY_V2 = agentWalletFactoryV2For(4663, {})!;
const LABEL = 123456789n;
const VALUE = 997_500_000_000_000n;
const SCOPE = 42n;
const CONTEXT = 987654321n;
const WALLET_ABI = parseAbi(['function ownerExecute(address target, uint256 value, bytes data) returns (bytes)']);

function makeNote(o: Partial<Note> = {}): Note {
  const s = newSecrets();
  return { id: noteId(), chainId: 4663, pool: POOL, asset: '0x0000000000000000000000000000000000000000', value: VALUE.toString(), label: LABEL.toString(), ...secretsRecord(s), commitment: commitmentOf(VALUE, LABEL, s.precommitment).toString(), leafIndex: 0, status: 'unspent', origin: { kind: 'deposit' }, createdAt: 1, ...o };
}

function file(content: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-notes-'));
  const p = path.join(dir, 'notes.json');
  writeFileSync(p, content);
  return p;
}

function depositedLog(n: Note, depositor: Address) {
  const ev = POOL_ABI.find((x) => x.type === 'event' && x.name === 'Deposited')!;
  return {
    address: POOL,
    topics: encodeEventTopics({ abi: [ev], eventName: 'Deposited', args: { depositor } }),
    data: encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint256' }],
      [BigInt(n.commitment!), BigInt(n.label!), BigInt(n.value), BigInt(n.precommitment), Number(n.leafIndex ?? 0), 1n],
    ),
    transactionHash: `0x${'ab'.repeat(32)}` as Hex,
    blockNumber: 10n,
    logIndex: 0,
  };
}

function fakeChain(o: { depositor: Address; spent?: boolean; logs?: unknown[]; aspRoot?: bigint; revert?: boolean }) {
  const calls: { from?: string; to: string; data: Hex }[] = [];
  const client = {
    async readContract(r: { address: string; functionName: string; args?: readonly unknown[] }) {
      switch (r.functionName) {
        case 'spentNullifiers':
          return o.spent ?? false;
        case 'depositors':
          return o.depositor;
        case 'ragequitContext':
          return CONTEXT;
        case 'SCOPE':
          return SCOPE;
        case 'aspRoot':
          return o.aspRoot ?? 0n;
        case 'isWallet':
          return getAddress(r.address) === FACTORY_V2 && getAddress(r.args![0] as string) === WALLET;
        case 'owner':
          return OWNER;
        default:
          throw new Error(`unexpected read ${r.functionName}`);
      }
    },
    async getCode({ address }: { address: string }) {
      return getAddress(address) === WALLET ? '0x6080' : '0x';
    },
    async call(c: { account: string; to: string; data: Hex }) {
      calls.push({ from: c.account, to: c.to, data: c.data });
      if (o.revert) throw new Error('execution reverted: NotDepositor');
      return { data: '0x' };
    },
    async estimateGas() {
      return 150_000n;
    },
    async getBlockNumber() {
      return st.fromBlock + 1_000n;
    },
    async getLogs() {
      if (!o.logs) throw new Error('method not allowed');
      return o.logs;
    },
    async getTransactionReceipt() {
      return { logs: o.logs ?? [] };
    },
  };
  return { rc: { chain: { id: 4663 }, client } as never, calls };
}

const fakeProve: ProveFn = async ({ circuit, input }) => {
  const proof = Array.from({ length: 24 }, (_, k) => String(k + 1));
  if (circuit === 'ragequit_main') {
    const i = input as Record<string, string>;
    return { proof, publicSignals: ['0', nullifierHashOf(BigInt(i.nullifier!)).toString(), i.value!, i.label!, i.context!] };
  }
  const i = input as Record<string, string>;
  return { proof, publicSignals: ['11', '22', i.withdrawnValue!, i.stateRoot!, i.aspRoot!, i.context!] };
};

// The ragequit check compares pub[0] with the note's commitment: a fake prover that knows it.
const proveFor = (n: Note): ProveFn => async (p) => {
  const r = await fakeProve(p);
  if (p.circuit === 'ragequit_main') r.publicSignals[0] = n.commitment!;
  return r;
};

const secretsOf = (n: Note) => [n.nullifier, n.secret];
const noSecrets = (out: unknown, n: Note) => {
  const s = JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  for (const x of secretsOf(n)) expect(s).not.toContain(x);
};

describe('notes file', () => {
  it('reads the plain notes file, { notes } and an array; refuses relative paths, garbage and damaged notes without echoing them', async () => {
    const n = makeNote();
    const c = { ...emptyContents(1), notes: [n] };
    expect((await readNotesFile(file(JSON.stringify(c)))).map((x) => x.id)).toEqual([n.id]);
    expect((await readNotesFile(file(JSON.stringify({ notes: [n] }))))).toHaveLength(1);
    expect((await readNotesFile(file(JSON.stringify([n]))))).toHaveLength(1);
    await expect(readNotesFile('notes.json')).rejects.toThrow(/absolute path/);
    await expect(readNotesFile(path.join(os.tmpdir(), 'no-such-omega-notes.json'))).rejects.toThrow(/could not be found/);
    await expect(readNotesFile(file('{not json'))).rejects.toThrow(/not valid JSON/);
    const damaged = { ...n, secret: (BigInt(n.secret) + 1n).toString() };
    const e = await readNotesFile(file(JSON.stringify([damaged]))).catch((x: Error) => x);
    expect(String(e)).toMatch(/precommitment does not match/);
    expect(String(e)).not.toContain(damaged.secret);
    expect(String(e)).not.toContain(n.nullifier);
  });

  it('opens the encrypted backup only with the passphrase from the environment', async () => {
    const n = makeNote();
    const sealed = toBase64Url(sealJson(createSealSession('correct horse battery', { kind: 'scrypt', log2N: 10, r: 8, p: 1 }), { ...emptyContents(1), notes: [n] }));
    const p = file(sealed);
    await expect(readNotesFile(p, {})).rejects.toThrow(/OMEGA_PRIVACY_NOTES_PASSPHRASE/);
    await expect(readNotesFile(p, { OMEGA_PRIVACY_NOTES_PASSPHRASE: 'wrong' })).rejects.toThrow(/could not be opened/);
    expect((await readNotesFile(p, { OMEGA_PRIVACY_NOTES_PASSPHRASE: 'correct horse battery' }))[0]!.id).toBe(n.id);
  });
});

describe('omega_privacy_ragequit_build', () => {
  it('EOA depositor: pool.ragequit from the depositor, simulated, no secrets out', async () => {
    const n = makeNote({ depositor: EOA });
    const { rc, calls } = fakeChain({ depositor: EOA });
    const t = createPrivacyTools({ readClientFor: () => rc, prove: proveFor(n), env: {} });
    const out = (await t.privacyRagequitBuild({ notesFile: file(JSON.stringify([n])), noteId: n.id })) as { ok: boolean; kind: string; transactions: { to: string; from: string; data: Hex }[] };
    expect(out.ok).toBe(true);
    expect(out.kind).toBe('ragequit');
    expect(out.transactions[0]!.to).toBe(POOL);
    expect(out.transactions[0]!.from).toBe(EOA);
    expect(decodeFunctionData({ abi: POOL_ABI, data: out.transactions[0]!.data }).functionName).toBe('ragequit');
    expect(calls[0]!.from).toBe(EOA);
    noSecrets(out, n);
  });

  it('agent-wallet depositor: the owner’s ownerExecute(pool, 0, ragequit) on the wallet', async () => {
    const n = makeNote({ depositor: WALLET });
    const { rc, calls } = fakeChain({ depositor: WALLET });
    const t = createPrivacyTools({ readClientFor: () => rc, prove: proveFor(n), env: {} });
    const out = (await t.privacyRagequitBuild({ notesFile: file(JSON.stringify([n])), precommitment: n.precommitment, owner: OWNER })) as { ok: boolean; kind: string; transactions: { to: string; from: string; data: Hex }[]; agentWallet: { owner: string } };
    expect(out.ok).toBe(true);
    expect(out.kind).toBe('agent_wallet_ragequit');
    const tx = out.transactions[0]!;
    expect(tx.to).toBe(WALLET);
    expect(tx.from).toBe(OWNER);
    const d = decodeFunctionData({ abi: WALLET_ABI, data: tx.data });
    expect(d.args[0]).toBe(POOL);
    expect(d.args[1]).toBe(0n);
    expect(decodeFunctionData({ abi: POOL_ABI, data: d.args[2] as Hex }).functionName).toBe('ragequit');
    expect(calls[0]).toMatchObject({ from: OWNER, to: WALLET });
    noSecrets(out, n);
  });

  it('refuses the wrong owner, a spent note, a reverting simulation and an unknown pool', async () => {
    const n = makeNote({ depositor: WALLET });
    const f = file(JSON.stringify([n]));
    const t = (o: Parameters<typeof fakeChain>[0]) => createPrivacyTools({ readClientFor: () => fakeChain(o).rc, prove: proveFor(n), env: {} });
    expect(await t({ depositor: WALLET }).privacyRagequitBuild({ notesFile: f, noteId: n.id, owner: EOA })).toMatchObject({ ok: false, refused: 'wrong owner' });
    expect(await t({ depositor: WALLET, spent: true }).privacyRagequitBuild({ notesFile: f, noteId: n.id })).toMatchObject({ ok: false, refused: 'note already spent' });
    expect(await t({ depositor: WALLET, revert: true }).privacyRagequitBuild({ notesFile: f, noteId: n.id })).toMatchObject({ ok: false, refused: 'simulation reverted' });
    const other = makeNote({ pool: getAddress('0x9999999999999999999999999999999999999999') });
    await expect(t({ depositor: EOA }).privacyRagequitBuild({ notesFile: file(JSON.stringify([other])), noteId: other.id })).rejects.toThrow(/not one of Omega's privacy pools/);
    await expect(t({ depositor: EOA }).privacyRagequitBuild({ notesFile: f, noteId: n.id, chainId: 999 })).rejects.toThrow(/not deployed on chain 999/);
  });

  it('finds a pending agent-wallet note by its deposit transaction', async () => {
    const s = newSecrets();
    const pending: Note = { id: noteId(), chainId: 4663, pool: POOL, asset: '0x0000000000000000000000000000000000000000', value: '0', ...secretsRecord(s), status: 'pending', origin: { kind: 'deposit' }, depositor: WALLET, createdAt: 1 };
    const landed = { ...pending, value: VALUE.toString(), label: LABEL.toString(), commitment: commitmentOf(VALUE, LABEL, s.precommitment).toString(), leafIndex: 3 };
    const { rc } = fakeChain({ depositor: WALLET, logs: [depositedLog(landed, WALLET)] });
    const t = createPrivacyTools({ readClientFor: () => rc, prove: proveFor(landed), env: {} });
    const out = (await t.privacyRagequitBuild({ notesFile: file(JSON.stringify([pending])), noteId: pending.id, depositTxHash: `0x${'ab'.repeat(32)}` })) as { ok: boolean; note: { leafIndex: number; valueRaw: string } };
    expect(out.ok).toBe(true);
    expect(out.note).toMatchObject({ leafIndex: 3, valueRaw: VALUE.toString() });
    // Without the hash and with an RPC that refuses log searches: a clear refusal.
    const t2 = createPrivacyTools({ readClientFor: () => fakeChain({ depositor: WALLET }).rc, prove: proveFor(landed), env: {} });
    expect(await t2.privacyRagequitBuild({ notesFile: file(JSON.stringify([pending])), noteId: pending.id })).toMatchObject({ ok: false, refused: 'deposit not found' });
  });

  it('a quantum note without its one-time key is refused', async () => {
    const n = makeNote({ pool: QPOOL, depositor: EOA });
    const t = createPrivacyTools({ readClientFor: () => fakeChain({ depositor: EOA }).rc, prove: proveFor(n), env: {} });
    expect(await t.privacyRagequitBuild({ notesFile: file(JSON.stringify([n])), noteId: n.id })).toMatchObject({ ok: false, refused: 'no one-time key' });
  });
});

describe('omega_privacy_notes', () => {
  it('lists notes without secrets, with spent state, ASP approval and exit path', async () => {
    const n = makeNote({ depositor: WALLET });
    const { rc } = fakeChain({ depositor: WALLET, aspRoot: merkleRoot([LABEL]) });
    const fetchFn = (async (url: string) => new Response(JSON.stringify(url.includes('/v1/asp') ? { pool: POOL, root: merkleRoot([LABEL]).toString(), labels: [LABEL.toString()], policy: 'test' } : {}), { status: 200 })) as unknown as typeof fetch;
    const t = createPrivacyTools({ readClientFor: () => rc, prove: fakeProve, env: {}, fetchFn, relayerUrlFor: () => 'https://relay.test' });
    const out = (await t.privacyNotes({ notesFile: file(JSON.stringify([n])) })) as { notes: { onChain: string; aspApproved: boolean; poolDepositor: string; exitPath: { kind: string } }[] };
    expect(out.notes[0]).toMatchObject({ onChain: 'unspent', aspApproved: true, poolDepositor: WALLET, exitPath: { kind: 'ragequit' } });
    noSecrets(out, n);
  });
});

describe('omega_privacy_withdraw_build', () => {
  const n = makeNote({ depositor: EOA });
  const aspRoot = merkleRoot([LABEL]);
  const fetchFn = (async (url: string) => {
    if (url.includes('/v1/asp')) return new Response(JSON.stringify({ pool: POOL, root: aspRoot.toString(), labels: [LABEL.toString()], policy: 'test' }));
    if (url.includes('/v1/quote')) return new Response(JSON.stringify({ quoteId: '00000000-0000-4000-8000-000000000000', chainId: 4663, pool: POOL, minFee: '1000', feeRecipient: RELAY_PROC, processor: RELAY_PROC, expiresAt: '2030-01-01T00:00:00Z', maturity: 'live' }));
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;

  it('relayer mode: the job body (not sent), bound to this withdrawal', async () => {
    const { rc, calls } = fakeChain({ depositor: EOA, aspRoot, logs: [depositedLog(n, EOA)] });
    const t = createPrivacyTools({ readClientFor: () => rc, prove: fakeProve, env: {}, fetchFn, relayerUrlFor: () => 'https://relay.test' });
    const out = (await t.privacyWithdrawBuild({ notesFile: file(JSON.stringify([n])), noteId: n.id, recipient: RECIPIENT })) as { ok: boolean; sent: boolean; relayer: { request: { url: string; body: { withdrawal: { recipient: string; relayFee: string; processor: string }; publicSignals: string[]; quoteId: string } } } };
    expect(out).toMatchObject({ ok: true });
    expect(out.sent).toBe(false);
    const b = out.relayer.request.body;
    expect(out.relayer.request.url).toBe('https://relay.test/v1/jobs');
    expect(b.withdrawal).toMatchObject({ recipient: RECIPIENT, relayFee: '1000', processor: RELAY_PROC });
    expect(b.publicSignals[5]).toBe(computeShieldedContext(4663, POOL, SCOPE, { processor: RELAY_PROC, recipient: RECIPIENT, feeRecipient: RELAY_PROC, relayFee: 1000n, data: '0x' }).toString());
    expect(calls).toHaveLength(0); // nothing simulated or sent in relayer mode
    noSecrets(out, n);
  });

  it('self mode: pool.withdraw from the account; refuses an unapproved note and a missing relayer', async () => {
    const { rc } = fakeChain({ depositor: EOA, aspRoot, logs: [depositedLog(n, EOA)] });
    const t = createPrivacyTools({ readClientFor: () => rc, prove: fakeProve, env: {}, fetchFn, relayerUrlFor: () => 'https://relay.test' });
    const out = (await t.privacyWithdrawBuild({ notesFile: file(JSON.stringify([n])), noteId: n.id, recipient: RECIPIENT, mode: 'self', account: EOA })) as { ok: boolean; transactions: { to: string; from: string; data: Hex }[]; warning: string };
    expect(out).toMatchObject({ ok: true });
    expect(out.transactions[0]).toMatchObject({ to: POOL, from: EOA });
    expect(decodeFunctionData({ abi: POOL_ABI, data: out.transactions[0]!.data }).functionName).toBe('withdraw');
    expect(out.warning).toMatch(/public sender/);
    noSecrets(out, n);

    const other = makeNote({ label: '5' });
    const fixed = { ...other, commitment: commitmentOf(VALUE, 5n, BigInt(other.precommitment)).toString() };
    const t2 = createPrivacyTools({ readClientFor: () => fakeChain({ depositor: EOA, aspRoot, logs: [depositedLog(fixed, EOA)] }).rc, prove: fakeProve, env: {}, fetchFn, relayerUrlFor: () => 'https://relay.test' });
    expect(await t2.privacyWithdrawBuild({ notesFile: file(JSON.stringify([fixed])), noteId: fixed.id, recipient: RECIPIENT })).toMatchObject({ ok: false, refused: 'not approved yet' });
    const t3 = createPrivacyTools({ readClientFor: () => rc, prove: fakeProve, env: {}, fetchFn, relayerUrlFor: () => null });
    expect(await t3.privacyWithdrawBuild({ notesFile: file(JSON.stringify([n])), noteId: n.id, recipient: RECIPIENT })).toMatchObject({ ok: false, refused: 'no relayer' });
  });
});

describe('definitions', () => {
  it('three local tools', () => {
    expect(PRIVACY_TOOL_DEFINITIONS.map((d) => [d.name, d.kind])).toEqual([
      ['omega_privacy_notes', 'local'],
      ['omega_privacy_ragequit_build', 'local'],
      ['omega_privacy_withdraw_build', 'local'],
    ]);
  });
});

// Opt-in: a real ragequit proof on this machine with the repo's pinned key files (no network, no transaction).
describe.skipIf(process.env.OMEGA_LIVE !== '1')('local prover (OMEGA_LIVE=1)', () => {
  it('proves ragequit_main with the pinned keys and the proof matches the note', async () => {
    const dir = path.resolve(__dirname, '../../../apps/web/public/privacy/keys');
    const prove = localProver({ OMEGA_PRIVACY_KEYS_DIR: dir });
    const n = makeNote();
    const r = await prove({ chainId: 4663, circuit: 'ragequit_main', input: { value: n.value, label: n.label!, context: CONTEXT.toString(), nullifier: n.nullifier, secret: n.secret } });
    expect(r.proof).toHaveLength(24);
    expect(r.publicSignals).toEqual([n.commitment, nullifierHashOf(BigInt(n.nullifier)).toString(), n.value, n.label, CONTEXT.toString()]);
  }, 120_000);
});
