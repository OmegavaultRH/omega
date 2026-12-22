/**
 * Privacy in the extension itself: private-address keys from the Omega wallet (internal only, no spending key out),
 * privacy-pool jobs through the normal job checks, the sealed notes file in storage.local (compare-and-set between
 * pages), the CSP for in-extension proving and the bundled proving-key list.
 */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, getAddress, keccak256, type Address, type Hex } from 'viem';
import { stealthKeysFromWalletSignature, stealthKeysTypedData } from '@omega/crypto';
import { POOL_ABI, emptyContents, memorySealedBackend, type Note, type PoolInfo } from '@omega/privacy';
import { privateKeyToAccount } from 'viem/accounts';
import { contentSender, makeApp, makeEnv, MemArea, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { InternalRequests, NO_LEDGER_PAYLOAD } from '../shared/messages.ts';
import { LOCAL_KEYS, KEYS } from '../shared/store.ts';
import { extensionPagesCsp, PRIVACY_SERVICE_ORIGINS } from '../shared/csp.ts';
import { approveJob, deadDeposits, depositJob, depositKey, exitJob, registerJob, selfRelayJob } from '../ui/privacy/jobs.ts';
import { NotesChangedElsewhere, storageSealedBackend, setNotesBackend, notes, notesStore, saveNotes } from '../ui/privacy/notes.ts';
import { bundledManifestFetch, serviceOrigins } from '../ui/privacy/setup.ts';
import { bundledCircuitFetch } from '../ui/privacy/circuits.ts';
import { viewerRecord } from '../ui/privacy/stealth.ts';
import { hdPrivateKey } from '../shared/wallet.ts';
import { bytesToHex } from 'viem';

const PASS = 'correct horse battery staple';
const MNEMONIC = 'test test test test test test test test test test test junk'; // public anvil/hardhat test phrase
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const SITE = 'https://app.uniswap.org';
const FAST = { kind: 'scrypt', log2N: 10, r: 8, p: 1 } as const;

async function walletApp() {
  const fx = makeEnv();
  const app = makeApp(fx, { wallet: { pollWaitMs: 0 } });
  await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
  return { fx, app };
}

describe('wallet.stealthKeys (private address from the Omega wallet)', () => {
  it('returns the scanning half for an own account, matching the fixed key message, and never the spending key', async () => {
    const { fx, app } = await walletApp();
    const r = await call<{ account: string; viewingKey: string; spendingPublicKey: string; metaAddress: string }>(app, 'wallet.stealthKeys', { account: ACCT0 });
    expect(Object.keys(r).sort()).toEqual(['account', 'metaAddress', 'spendingPublicKey', 'viewingKey']);
    // The same keys the web app derives from the same fixed EIP-712 message signed by this account.
    const acct = privateKeyToAccount(bytesToHex(hdPrivateKey(MNEMONIC, 0)));
    const keys = await stealthKeysFromWalletSignature(ACCT0, await acct.signTypedData(stealthKeysTypedData(ACCT0) as never));
    expect(r.metaAddress).toBe(keys.stealthMetaAddress);
    expect(r.viewingKey).toBe(bytesToHex(keys.viewingKey));
    expect(JSON.stringify(r)).not.toContain(bytesToHex(keys.spendingKey).slice(2));
    expect(fx.local.dump() + fx.session.dump()).not.toContain(bytesToHex(keys.spendingKey).slice(2));
    expect(fx.local.dump() + fx.session.dump()).not.toContain(r.viewingKey.slice(2));
    expect(viewerRecord(r as never)).toMatchObject({ account: ACCT0, metaAddress: r.metaAddress });
    expect(NO_LEDGER_PAYLOAD.has('wallet.stealthKeys')).toBe(true);
  });

  it('takes nothing but an account: no message, domain or bytes from the caller', () => {
    expect(InternalRequests['wallet.stealthKeys'].safeParse({ account: ACCT0, message: 'x' }).success).toBe(false);
    expect(InternalRequests['wallet.stealthKeys'].safeParse({ account: ACCT0, typedData: {} }).success).toBe(false);
  });

  it('refuses sites, accounts the wallet does not hold, and a locked wallet', async () => {
    const { fx, app } = await walletApp();
    // Even a site the user granted cannot ask for it (content channel).
    fx.origins.add(`${SITE}/*`);
    await app.grants.grant(SITE);
    expect(await app.handle(msg('wallet.stealthKeys', { account: ACCT0 }), contentSender(SITE), 'content')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
    await expect(call(app, 'wallet.stealthKeys', { account: '0x000000000000000000000000000000000000dEaD' })).rejects.toThrow(/not_found/);
    await call(app, 'wallet.lock');
    await expect(call(app, 'wallet.stealthKeys', { account: ACCT0 })).rejects.toThrow();
  });

  it('checks the answer it shows: a meta-address that does not match its keys is refused', () => {
    const ok = { account: ACCT0, viewingKey: `0x${'11'.repeat(32)}`, spendingPublicKey: `0x02${'22'.repeat(32)}`, metaAddress: `0x02${'22'.repeat(32)}03${'33'.repeat(32)}` } as const;
    expect(viewerRecord(ok as never).metaAddress).toBe(ok.metaAddress);
    expect(() => viewerRecord({ ...ok, metaAddress: `0x03${'44'.repeat(32)}03${'33'.repeat(32)}` } as never)).toThrow(/does not match/);
    expect(() => viewerRecord({ ...ok, viewingKey: '0x12' } as never)).toThrow(/malformed/);
  });
});

// ---------------------------------------------------------------------------------------------------- jobs
const POOL: PoolInfo = { address: getAddress('0x1000000000000000000000000000000000000001'), asset: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18, minDeposit: 1n, vettingFeeBps: 25, label: 'ETH privacy pool', kind: 'classical' };
const USDG: PoolInfo = { ...POOL, address: getAddress('0x1000000000000000000000000000000000000002'), asset: getAddress('0x3000000000000000000000000000000000000003'), symbol: 'USDG', decimals: 6, label: 'USDG privacy pool' };

describe('privacy jobs go through the normal job checks', () => {
  it('a deposit carries the reviewed precommitment, value and display fields, and the job store accepts it', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const input = depositJob(4663, ACCT0, POOL, { id: 'n_0123456789abcdef', precommitment: '42' }, 10n ** 18n, '1 ETH', '0.9975 ETH');
    const d = decodeFunctionData({ abi: POOL_ABI, data: input.tx.data });
    expect(d.functionName).toBe('deposit');
    expect(d.args).toEqual([POOL.asset, 10n ** 18n, 42n]);
    expect(input.tx.value).toBe((10n ** 18n).toString());
    expect(input.material.calldataHash).toBe(keccak256(input.tx.data));
    expect(input.idempotencyKey).toBe(depositKey('n_0123456789abcdef'));
    for (const k of ['amount', 'balanceChange', 'feeOmega', 'route', 'feeNetwork']) expect(input.display[k]).toBeTruthy();
    const r = await call(app, 'jobs.create', input);
    expect(r.job.kind).toBe('privacy_deposit');
    expect(r.job.material.to).toBe(POOL.address);
  });

  it('an ERC-20 deposit sends no native value; its allowance is for exactly the amount', async () => {
    const app = makeApp(makeEnv());
    const dep = depositJob(4663, ACCT0, USDG, { id: 'n_0123456789abcdef', precommitment: '1' }, 5_000_000n, '5 USDG', '4.98 USDG');
    expect(dep.tx.value).toBe('0');
    const ap = approveJob(4663, ACCT0, USDG, 5_000_000n, '5 USDG');
    expect(ap.tx.to).toBe(USDG.asset);
    expect(ap.tx.data.endsWith(5_000_000n.toString(16).padStart(64, '0'))).toBe(true);
    for (const j of [dep, ap]) expect((await call(app, 'jobs.create', j)).job.material.chainId).toBe(4663);
  });

  it('self-relayed withdrawals, exits and the registry publish are accepted with value 0 and their exact calldata', async () => {
    const app = makeApp(makeEnv());
    const call1 = { to: POOL.address, data: '0xdeadbeef' as Hex };
    for (const j of [selfRelayJob(4663, ACCT0, POOL, 'n_1', call1, 5n, '5 wei', 'Withdraw', 'public'), exitJob(4663, ACCT0, POOL, 'n_1', call1, 5n, '5 wei', 'Pool (ragequit)'), registerJob(4663, ACCT0, { to: getAddress('0x6538653865386538653865386538653865386538'), data: '0x01' })]) {
      expect(j.tx.value).toBe('0');
      const r = await call(app, 'jobs.create', j);
      expect(r.job.material.calldataHash).toBe(keccak256(j.tx.data));
    }
    // Two withdrawals of the same note are two jobs (a retry after a failure is a new proof).
    expect(selfRelayJob(4663, ACCT0, POOL, 'n_1', call1, 5n, '', '', '').idempotencyKey).not.toBe(selfRelayJob(4663, ACCT0, POOL, 'n_1', call1, 5n, '', '', '').idempotencyKey);
  });

  it('forgets a pending deposit only when its job was rejected or failed', () => {
    const base = { chainId: 4663, pool: POOL.address, asset: POOL.asset, value: '1', nullifier: '1', secret: '2', precommitment: '3', status: 'pending', origin: { kind: 'deposit' }, createdAt: 1 } as const;
    const ns = ['n_a000000000000000', 'n_b000000000000000', 'n_c000000000000000', 'n_d000000000000000'].map((id) => ({ ...base, id }) as Note);
    const jobs = [
      { idempotencyKey: depositKey('n_a000000000000000'), state: 'rejected' },
      { idempotencyKey: depositKey('n_b000000000000000'), state: 'failed' },
      { idempotencyKey: depositKey('n_c000000000000000'), state: 'submitted' },
    ] as never;
    expect(deadDeposits(ns, jobs)).toEqual(['n_a000000000000000', 'n_b000000000000000']);
  });
});

// ---------------------------------------------------------------------------------------------------- notes file
describe('notes file in storage.local', () => {
  it('is an allowed local key and holds only the sealed file', async () => {
    expect(LOCAL_KEYS.has(KEYS.privacyNotes)).toBe(true);
    const area = new MemArea();
    setNotesBackend(storageSealedBackend(area), FAST);
    await notes.load();
    expect(notesStore.get().status).toBe('none');
    await notes.create('a long notes passphrase', 1);
    await saveNotes((c) => ({ ...c, receiveCodes: [] }), 2);
    const raw = area.data.get(KEYS.privacyNotes) as string;
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(raw).not.toContain('receiveCodes');
    expect([...area.data.keys()]).toEqual([KEYS.privacyNotes]);
  });

  it('refuses to overwrite a file another page changed, and locks this page’s stale copy', async () => {
    const area = new MemArea();
    setNotesBackend(storageSealedBackend(area), FAST);
    await notes.load();
    await notes.create('a long notes passphrase', 1);
    // Another page (its own backend over the same area) writes a newer file.
    const other = storageSealedBackend(area);
    await other.get();
    const before = area.data.get(KEYS.privacyNotes);
    await other.put(`${before as string}AA`);
    await expect(saveNotes((c) => c, 3)).rejects.toBeInstanceOf(NotesChangedElsewhere);
    expect(area.data.get(KEYS.privacyNotes)).toBe(`${before as string}AA`);
    expect(notesStore.get().status).toBe('locked');
  });

  it('treats the late change event of its own earlier write as its own (create, then a quick sync, must not lock)', async () => {
    const area = new MemArea();
    const b = storageSealedBackend(area);
    await b.get();
    const first = `${'A'.repeat(80)}`;
    const second = `${'B'.repeat(80)}`;
    await b.put(first);
    await b.put(second);
    expect(b.isOwn(first)).toBe(true);
    expect(b.isOwn(second)).toBe(true);
    expect(b.isOwn(`${'C'.repeat(80)}`)).toBe(false);
  });

  it('opens a backup made by the web app format (same OMGS sealing), refusing a wrong passphrase', async () => {
    const { NoteVault } = await import('@omega/privacy');
    const web = new NoteVault(() => mem, undefined, () => FAST);
    const mem = memorySealedBackend();
    await web.create('web passphrase here', 1);
    await web.update((c) => ({ ...c, notes: [] }), 2);
    const sealed = await web.exportSealed();
    const area = new MemArea();
    setNotesBackend(storageSealedBackend(area), FAST);
    await notes.load();
    await expect(notes.restore(sealed, 'wrong')).rejects.toThrow();
    expect(area.data.size).toBe(0);
    await notes.restore(sealed, 'web passphrase here');
    expect(notesStore.get()).toMatchObject({ status: 'unlocked', contents: { v: emptyContents().v } });
  });
});

// ---------------------------------------------------------------------------------------------------- build / CSP
describe('proving in the extension', () => {
  it('CSP: WebAssembly only (no JS eval), and only the Omega web app and relayer added', () => {
    const csp = extensionPagesCsp([], { privacy: true });
    const script = csp.split('; ').find((d) => d.startsWith('script-src '))!;
    expect(script).toBe("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/'unsafe-eval'|unsafe-inline/);
    const connect = csp.split('; ').find((d) => d.startsWith('connect-src '))!.split(' ');
    for (const o of PRIVACY_SERVICE_ORIGINS) expect(connect).toContain(o);
    expect(PRIVACY_SERVICE_ORIGINS.every((o) => o.startsWith('https://'))).toBe(true);
    expect(extensionPagesCsp()).not.toContain('wasm-unsafe-eval');
  });

  it('reads the key list from the copy inside the extension; every other URL goes out unchanged', async () => {
    const b = { keysPin: 'a'.repeat(64), keysBase: 'https://app.omegavault.tech/privacy/keys/', relayerUrl: 'https://relay.omegavault.tech' };
    const seen: string[] = [];
    const f = bundledManifestFetch(b, '/privacy/keys-manifest.json', (async (u: string) => (seen.push(String(u)), new Response('x'))) as never);
    await f('https://app.omegavault.tech/privacy/keys/manifest.json');
    await f('https://app.omegavault.tech/privacy/keys/withdraw_main.0123456789abcdef.zkey');
    expect(seen).toEqual(['/privacy/keys-manifest.json', 'https://app.omegavault.tech/privacy/keys/withdraw_main.0123456789abcdef.zkey']);
    expect(serviceOrigins(b)).toEqual(['https://app.omegavault.tech/*', 'https://relay.omegavault.tech/*']);
  });

  it('the prover reads circuit wasm from the package only; keys (data) still come from the web app', async () => {
    const base = 'https://app.omegavault.tech/privacy/keys/';
    const seen: string[] = [];
    const f = bundledCircuitFetch(base, (async (u: string) => (seen.push(String(u)), new Response('x'))) as never);
    await f(`${base}withdraw_main.bc2660732d7e0a80.wasm`);
    await f(`${base}withdraw_main.75260778450f9bbd.zkey`);
    await f(`${base}withdraw_main.93a852d3683cd08d.vkey.json`);
    // Any other .wasm is refused, never downloaded.
    expect((await f(`${base}../evil.0123456789abcdef.wasm`)).status).toBe(404);
    expect((await f('https://elsewhere.example/withdraw_main.bc2660732d7e0a80.wasm')).status).toBe(404);
    expect((await f(`${base}sub/withdraw_main.bc2660732d7e0a80.wasm`)).status).toBe(404);
    expect(seen).toEqual([
      '/privacy/circuits/withdraw_main.bc2660732d7e0a80.wasm',
      `${base}withdraw_main.75260778450f9bbd.zkey`,
      `${base}withdraw_main.93a852d3683cd08d.vkey.json`,
    ]);
  });
});

describe('EXT-N1 decrypted notes lock with the wallet and after the idle time', () => {
  it('lockNotes (Lock now, wallet auto-lock) and the idle timer lock an open notes file', async () => {
    const { lockNotes, notesIdleLock } = await import('../ui/privacy/notesLock.ts');
    setNotesBackend(storageSealedBackend(new MemArea()), FAST);
    await notes.load();
    await notes.create('a long notes passphrase', 1);
    expect(notesStore.get().status).toBe('unlocked');
    // Before the fix only the manual button on the Privacy screen locked them; Lock now left them open.
    lockNotes();
    expect(notesStore.get().status).toBe('locked');

    await notes.unlock('a long notes passphrase');
    let t = 0;
    const idle = notesIdleLock(60_000, () => t);
    t = 59_000;
    expect(idle.check()).toBe(false);
    idle.touch();
    t = 118_000;
    expect(idle.check()).toBe(false);
    expect(notesStore.get().status).toBe('unlocked');
    t = 120_000;
    expect(idle.check()).toBe(true);
    expect(notesStore.get().status).toBe('locked');
  });
});
