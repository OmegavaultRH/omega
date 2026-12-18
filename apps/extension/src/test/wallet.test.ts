/**
 * Built-in wallet: BIP-39/32 vectors, encryption at rest, lock/session wiping, storage hygiene, signature validity,
 * and the dApp-provider attack suite (origin binding, approval required, expiry, channel separation).
 * Keys here are public test vectors or random synthetic keys. Nothing touches a public network: RPC is faked.
 */
import { describe, expect, it } from 'vitest';
import { bytesToHex, keccak256, parseTransaction, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { contentSender, internalSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { InternalRequests, MUTATING, NO_LEDGER_PAYLOAD } from '../shared/messages.ts';
import { hdAddress, hdPrivateKey } from '../shared/wallet.ts';
import type { FetchLike } from '../shared/walletRpc.ts';

const PASS = 'correct horse battery staple';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk'; // public anvil/hardhat test phrase
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCT1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SITE = 'https://app.uniswap.org';
const SITE_B = 'https://app.aave.com';

/** Fake JSON-RPC for chain `chainId`: canned answers; captures raw transactions. Never on a network. */
function fakeRpc(chainId: number) {
  const sent: Hex[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    const answers: Record<string, unknown> = {
      eth_chainId: `0x${chainId.toString(16)}`,
      eth_getTransactionCount: '0x5',
      eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' },
      eth_maxPriorityFeePerGas: '0x5f5e100',
      eth_estimateGas: '0x5208',
    };
    if (method === 'eth_sendRawTransaction') {
      sent.push(params[0] as Hex);
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result: keccak256(params[0] as Hex) }) };
    }
    if (!(method in answers)) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } }) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result: answers[method] }) };
  };
  return { fetch, sent };
}

async function setup(opts: { mnemonic?: string; site?: string[]; rpcChain?: number } = {}) {
  const fx = makeEnv();
  const rpc = fakeRpc(opts.rpcChain ?? 4663);
  const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch } });
  for (const o of opts.site ?? []) {
    fx.origins.add(`${o}/*`);
    await app.grants.grant(o);
  }
  if (opts.mnemonic) await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: opts.mnemonic });
  return { fx, app, rpc };
}

const dapp = (app: ReturnType<typeof makeApp>, origin: string, method: string, params?: unknown[], extra: Record<string, unknown> = {}) =>
  app.handle(msg('dapp.rpc', { method, ...(params ? { params } : {}) }), contentSender(origin, extra), 'content');
const poll = (app: ReturnType<typeof makeApp>, origin: string, requestId: string, extra: Record<string, unknown> = {}) => app.handle(msg('dapp.poll', { requestId }), contentSender(origin, extra), 'content');

async function connect(app: ReturnType<typeof makeApp>, origin: string, account = ACCT0) {
  const r = (await dapp(app, origin, 'eth_requestAccounts')) as { ok: true; data: { pending: string } };
  await call(app, 'walletRequest.decide', { id: r.data.pending, approve: true, account, maxFeeWei: '1000000000000000000' });
  return r.data.pending;
}

// ---------------------------------------------------------------- encryption at rest
// Vectors, round trip, tamper and KDF-bound tests for the shared helpers: packages/crypto/src/hdWallet.test.ts.
describe('encryption at rest (extension defaults)', () => {
  it('production default is Argon2id 64 MiB, t=3', async () => {
    const fx = makeEnv();
    const app = makeApp(fx, { kdf: undefined as never, allowWeakKdf: false });
    // makeApp spreads FAST_KDF first; an explicit undefined kdf falls back to DEVICE_KDF_DEFAULT in the wallet.
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: TEST_MNEMONIC });
    expect((await call(app, 'state.get')).wallet.kdf).toBe('argon2id m=65536KiB t=3 p=1');
  }, 30_000);
});


// ---------------------------------------------------------------- lifecycle through messages
describe('wallet lifecycle (messages)', () => {
  it('create → 24 words, not backed up, unlocked; reveal needs the password; backup quiz checked in the background', async () => {
    const { app } = await setup();
    await expect(call(app, 'wallet.create', { password: 'short' })).rejects.toMatchObject({ code: 'invalid_payload' });
    const { accounts } = await call(app, 'wallet.create', { password: PASS });
    expect(accounts).toEqual([{ address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/), label: 'Account 1', kind: 'hd', index: 0 }]);
    let snap = await call(app, 'state.get');
    expect(snap.wallet).toMatchObject({ locked: false, backedUp: false, hasMnemonic: true, selected: accounts[0].address, kdf: 'argon2id m=64KiB t=1 p=1' });
    expect(snap.profile.watch.address).toBe(accounts[0].address);
    await expect(call(app, 'wallet.create', { password: PASS })).rejects.toMatchObject({ code: 'conflict' });
    await expect(call(app, 'wallet.revealPhrase', { password: 'wrong password' })).rejects.toMatchObject({ code: 'bad_passphrase' });
    const { words } = await call(app, 'wallet.revealPhrase', { password: PASS });
    expect(words).toHaveLength(24);
    expect(hdAddress(words.join(' '), 0)).toBe(accounts[0].address);
    const wrong = { answers: [{ index: 0, word: words[0] }, { index: 5, word: words[5] }, { index: 9, word: words[9] === 'zoo' ? 'abandon' : 'zoo' }] };
    expect(await call(app, 'wallet.backupVerify', wrong)).toEqual({ ok: false });
    await expect(call(app, 'wallet.backupVerify', { answers: [{ index: 0, word: words[0] }, { index: 0, word: words[0] }, { index: 1, word: words[1] }] })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'wallet.backupVerify', { answers: [{ index: 0, word: words[0] }] })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect((await call(app, 'state.get')).wallet.backedUp).toBe(false);
    expect(await call(app, 'wallet.backupVerify', { answers: [{ index: 3, word: words[3] }, { index: 11, word: ` ${words[11].toUpperCase()} ` }, { index: 23, word: words[23] }] })).toEqual({ ok: true });
    snap = await call(app, 'state.get');
    expect(snap.wallet.backedUp).toBe(true);
  });

  it('imports count as backed up; 12-word phrase gives the known address; accounts, select, rename', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC });
    let snap = await call(app, 'state.get');
    expect(snap.wallet).toMatchObject({ backedUp: true, hasMnemonic: true, locked: false, accounts: [{ address: ACCT0, kind: 'hd', index: 0 }] });
    const r = await call(app, 'wallet.addAccount', { label: 'Trading' });
    expect(r.accounts[1]).toEqual({ address: ACCT1, label: 'Trading', kind: 'hd', index: 1 });
    await call(app, 'wallet.selectAccount', { address: ACCT1 });
    snap = await call(app, 'state.get');
    expect(snap.wallet.selected).toBe(ACCT1);
    expect(snap.profile.watch).toMatchObject({ address: ACCT1, label: 'Trading' });
    await call(app, 'wallet.renameAccount', { address: ACCT1, label: 'Savings' });
    expect((await call(app, 'state.get')).profile.watch.label).toBe('Savings');
    await expect(call(app, 'wallet.selectAccount', { address: '0x000000000000000000000000000000000000dEaD' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('bad phrase / bad key refused; private-key wallet has no phrase and no HD accounts; importKey adds one', async () => {
    const { app } = await setup();
    await expect(call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: 'abandon '.repeat(11) + 'abandon' })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'wallet.import', { password: PASS, kind: 'privateKey', secret: '0x1234' })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'wallet.import', { password: PASS, kind: 'privateKey', secret: '0x' + '0'.repeat(64) })).rejects.toMatchObject({ code: 'invalid_payload' });
    const pk = generatePrivateKey();
    const addr = privateKeyToAccount(pk).address;
    const { accounts } = await call(app, 'wallet.import', { password: PASS, kind: 'privateKey', secret: pk.slice(2) });
    expect(accounts).toEqual([{ address: addr, label: 'Imported 1', kind: 'imported' }]);
    expect((await call(app, 'state.get')).wallet).toMatchObject({ hasMnemonic: false, backedUp: true });
    await expect(call(app, 'wallet.revealPhrase', { password: PASS })).rejects.toMatchObject({ code: 'not_found' });
    await expect(call(app, 'wallet.addAccount', {})).rejects.toMatchObject({ code: 'conflict' });
    const pk2 = generatePrivateKey();
    await expect(call(app, 'wallet.importKey', { password: 'wrong password', privateKey: pk2 })).rejects.toMatchObject({ code: 'bad_passphrase' });
    const r = await call(app, 'wallet.importKey', { password: PASS, privateKey: pk2 });
    expect(r.accounts.map((a: { address: string }) => a.address)).toEqual([addr, privateKeyToAccount(pk2).address]);
    await call(app, 'wallet.lock');
    await call(app, 'wallet.unlock', { password: PASS }); // re-sealed blob opens and both addresses verify
    await expect(call(app, 'wallet.importKey', { password: PASS, privateKey: pk2 })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('lock wipes the session; unlock with the wrong password fails; vault.lock ("Lock now") locks the wallet too', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC });
    expect(fx.session.data.has('omega.walletSession')).toBe(true);
    await call(app, 'wallet.lock');
    expect(fx.session.data.has('omega.walletSession')).toBe(false);
    expect((await call(app, 'state.get')).wallet).toMatchObject({ locked: true, lockExpiresAt: null });
    await expect(call(app, 'wallet.addAccount', {})).rejects.toMatchObject({ code: 'locked' });
    await expect(call(app, 'wallet.unlock', { password: 'wrong password' })).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect(await call(app, 'wallet.unlock', { password: PASS })).toEqual({ state: 'unlocked' });
    await call(app, 'vault.lock');
    expect((await call(app, 'state.get')).wallet.locked).toBe(true);
    expect(fx.session.data.has('omega.walletSession')).toBe(false);
  });

  it('auto-locks on idle (settings), at 30 min absolute, and across worker restarts', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC });
    await call(app, 'settings.update', { idleLockMinutes: 1 });
    expect(fx.alarms.get('omega.wallet.autolock')!.scheduledTime).toBe(fx.now() + 60_000);
    fx.advance(61_000);
    await app.onAlarm('omega.wallet.autolock');
    expect(fx.session.data.has('omega.walletSession')).toBe(false);
    await call(app, 'settings.update', { idleLockMinutes: 5 });
    await call(app, 'wallet.unlock', { password: PASS });
    for (let i = 0; i < 7; i++) {
      fx.advance(4 * 60_000);
      await call(app, 'vault.touch');
    }
    const app2 = makeApp(fx, { wallet: { pollWaitMs: 0 } });
    expect((await call(app2, 'state.get')).wallet.locked).toBe(false); // survived the restart
    fx.advance(3 * 60_000);
    await app2.boot();
    expect((await call(app2, 'state.get')).wallet.locked).toBe(true);
  });

  it('rate-limits unlock and reveal attempts', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC });
    const codes: string[] = [];
    for (let i = 0; i < 7; i++) codes.push(await call(app, i % 2 ? 'wallet.revealPhrase' : 'wallet.unlock', { password: `wrong-${i}-password` }).then(() => 'ok', (e) => e.code));
    expect(codes.slice(0, 5)).toEqual(Array(5).fill('bad_passphrase'));
    expect(codes.slice(5)).toEqual(['rate_limited', 'rate_limited']);
  });

  it('remove needs the typed text and backup acknowledgement; wipes record, session and connections', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    await expect(call(app, 'wallet.remove', { confirmText: 'yes', backupAcknowledged: true })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'wallet.remove', { confirmText: 'REMOVE WALLET', backupAcknowledged: false })).rejects.toMatchObject({ code: 'invalid_payload' });
    const snap = await call(app, 'wallet.remove', { confirmText: 'REMOVE WALLET', backupAcknowledged: true });
    expect(snap.wallet).toBeNull();
    expect(snap.connections).toEqual([]);
    expect([...fx.local.data.keys()].filter((k) => k.startsWith('omega.wallet'))).toEqual([]);
    expect([...fx.session.data.keys()].filter((k) => k.startsWith('omega.wallet'))).toEqual([]);
  });
});

// ---------------------------------------------------------------- storage hygiene
describe('no secret ever reaches storage.local, the ledger, the audit log, or session after lock', () => {
  it('dumps hold no phrase words, no private key hex, no password', async () => {
    const { app, fx } = await setup({ site: [SITE] });
    await call(app, 'wallet.create', { password: PASS });
    const { words } = await call(app, 'wallet.revealPhrase', { password: PASS });
    const phrase = words.join(' ');
    const pk0 = bytesToHex(hdPrivateKey(phrase, 0)).slice(2);
    const extra = generatePrivateKey();
    await call(app, 'wallet.importKey', { password: PASS, privateKey: extra });
    await call(app, 'wallet.backupVerify', { answers: [0, 1, 2].map((i) => ({ index: i, word: words[i] })) });
    await call(app, 'wallet.addAccount', {});
    const check = (dump: string) => {
      expect(dump).not.toContain(PASS);
      expect(dump.toLowerCase()).not.toContain(pk0);
      expect(dump.toLowerCase()).not.toContain(extra.slice(2));
      for (let i = 0; i + 3 <= words.length; i++) expect(dump).not.toContain(words.slice(i, i + 3).join(' '));
      expect(dump).not.toMatch(new RegExp(`\\b${words[0]}\\b[\\s\\S]{0,4}\\b${words[1]}\\b[\\s\\S]{0,4}\\b${words[2]}\\b`));
    };
    check(fx.local.dump()); // while unlocked: local holds ciphertext only
    check(fx.session.dump()); // session holds the wrapped secrets + ledger; no plaintext
    await call(app, 'wallet.lock');
    check(fx.local.dump());
    check(fx.session.dump());
    expect(fx.session.dump()).not.toMatch(/walletSession/);
    check(JSON.stringify(await call(app, 'audit.list')));
    check(JSON.stringify(await call(app, 'diagnostics.preview')));
    // ledger entries for secret-bearing types carry no data
    const ledger = Object.entries(Object.fromEntries(fx.session.data)).filter(([k]) => k.startsWith('omega.req.'));
    expect(ledger.length).toBeGreaterThan(0);
    for (const t of ['wallet.create', 'wallet.import', 'wallet.unlock', 'wallet.revealPhrase', 'wallet.importKey', 'wallet.backupVerify'] as const) expect(NO_LEDGER_PAYLOAD.has(t)).toBe(true);
    expect(MUTATING.has('wallet.revealPhrase')).toBe(false);
  });
});

// ---------------------------------------------------------------- dApp provider: attack suite
describe('dApp provider: origin binding, approval, expiry, channels', () => {
  it('no wallet: every standard method answers 4200 (as before)', async () => {
    const { app } = await setup({ site: [SITE] });
    expect(await dapp(app, SITE, 'eth_requestAccounts')).toMatchObject({ ok: true, data: { rpcError: { code: 4200 } } });
    expect(await app.handle(msg('dapp.hello'), contentSender(SITE), 'content')).toMatchObject({ ok: true, data: { wallet: false, canSign: false, name: 'Omega (review only)' } });
  });

  it('ungranted origin, iframe, inactive document, spoofed origin field: rejected before anything happens', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    expect(await dapp(app, 'https://evil.example', 'eth_requestAccounts')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await dapp(app, SITE, 'eth_requestAccounts', undefined, { frameId: 3 })).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await dapp(app, SITE, 'eth_requestAccounts', undefined, { documentLifecycle: 'prerender' })).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await dapp(app, SITE, 'eth_requestAccounts', undefined, { url: 'https://evil.example/x' })).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    const spoof = await app.handle(msg('dapp.rpc', { method: 'eth_requestAccounts', origin: SITE_B }), contentSender(SITE), 'content');
    expect(spoof).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
    expect(fx.opened).toEqual([]);
  });

  it('eth_accounts is [] before connect; connect opens the approval window; origin B learns nothing', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE, SITE_B] });
    expect(await dapp(app, SITE, 'eth_chainId')).toMatchObject({ ok: true, data: { result: '0x1237' } });
    expect(await dapp(app, SITE, 'eth_accounts')).toMatchObject({ ok: true, data: { result: [] } });
    expect(await dapp(app, SITE, 'personal_sign', ['0x68656c6c6f', ACCT0])).toMatchObject({ ok: true, data: { rpcError: { code: 4100 } } });
    const r = (await dapp(app, SITE, 'eth_requestAccounts')) as { ok: true; data: { pending: string } };
    const id = r.data.pending;
    expect(id).toMatch(/^wr_[0-9a-f]{32}$/);
    expect(fx.opened).toEqual([`dashboard.html#/approve/${id}`]);
    // A second connect from the same tab reuses the window
    expect(await dapp(app, SITE, 'eth_requestAccounts')).toMatchObject({ ok: true, data: { pending: id } });
    expect(fx.opened).toHaveLength(1);
    // Before the decision: pending for the right origin+tab, not_found for anyone else
    expect(await poll(app, SITE, id)).toMatchObject({ ok: true, data: { status: 'pending' } });
    expect(await poll(app, SITE_B, id)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await poll(app, SITE, id, { tab: { id: 8 } })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    // The page cannot decide its own request (internal channel only)
    expect(await app.handle(msg('walletRequest.decide', { id, approve: true, maxFeeWei: '1000000000000000000' }), contentSender(SITE), 'content')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
    const view = await call(app, 'walletRequest.get', { id });
    expect(view).toMatchObject({ id, origin: SITE, method: 'eth_requestAccounts', chainId: 4663, status: 'pending', screening: { verdict: 'ok' } });
    expect((await call(app, 'state.get')).walletRequests).toEqual([{ id, origin: SITE, method: 'eth_requestAccounts', receivedAt: fx.now(), expiresAt: fx.now() + 600_000 }]);
    await call(app, 'walletRequest.decide', { id, approve: true, account: ACCT0, maxFeeWei: '1000000000000000000' });
    expect(await poll(app, SITE, id)).toMatchObject({ ok: true, data: { status: 'done', result: [ACCT0] } });
    expect(await poll(app, SITE_B, id)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await dapp(app, SITE, 'eth_accounts')).toMatchObject({ ok: true, data: { result: [ACCT0] } });
    expect(await dapp(app, SITE_B, 'eth_accounts')).toMatchObject({ ok: true, data: { result: [] } });
    expect((await call(app, 'state.get')).connections).toEqual([{ origin: SITE, accounts: [ACCT0], grantedAt: fx.now() }]);
    // revoke the connection, then the site permission
    await call(app, 'wallet.connections.revoke', { origin: SITE });
    expect(await dapp(app, SITE, 'eth_accounts')).toMatchObject({ ok: true, data: { result: [] } });
    await connect(app, SITE);
    await call(app, 'permissions.revoke', { origin: SITE });
    expect((await call(app, 'state.get')).connections).toEqual([]);
  });

  it('personal_sign: nothing is signed until approved in the window; locked → "locked"; signature recovers', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    const r = (await dapp(app, SITE, 'personal_sign', ['0x48656c6c6f204f6d656761', ACCT0])) as { ok: true; data: { pending: string } };
    const id = r.data.pending;
    const view = await call(app, 'walletRequest.get', { id });
    expect(view).toMatchObject({ method: 'personal_sign', account: ACCT0, message: { hex: '0x48656c6c6f204f6d656761', utf8: 'Hello Omega' } });
    expect(view.result).toBeUndefined();
    expect(await poll(app, SITE, id)).toMatchObject({ ok: true, data: { status: 'pending' } });
    await call(app, 'wallet.lock');
    await expect(call(app, 'walletRequest.decide', { id, approve: true, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'locked' });
    expect(await poll(app, SITE, id)).toMatchObject({ ok: true, data: { status: 'pending' } }); // still waiting
    await call(app, 'wallet.unlock', { password: PASS });
    const d = await call(app, 'walletRequest.decide', { id, approve: true, maxFeeWei: '1000000000000000000' });
    expect(await recoverMessageAddress({ message: 'Hello Omega', signature: d.result })).toBe(ACCT0);
    expect(await poll(app, SITE, id)).toMatchObject({ ok: true, data: { status: 'done', result: d.result } });
    await expect(call(app, 'walletRequest.decide', { id, approve: true, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('personal_sign screening: blind 32-byte hash and a sign-in message for another domain are high risk', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    const h = (await dapp(app, SITE, 'personal_sign', [keccak256('0x01'), ACCT0])) as { ok: true; data: { pending: string } };
    expect((await call(app, 'walletRequest.get', { id: h.data.pending })).screening).toMatchObject({ verdict: 'high', findings: [{ code: 'blind_hash' }] });
    const siwe = 'opensea.io wants you to sign in with your Ethereum account:\n' + ACCT0;
    const s = (await dapp(app, SITE, 'personal_sign', [siwe, ACCT0])) as { ok: true; data: { pending: string } };
    expect((await call(app, 'walletRequest.get', { id: s.data.pending })).screening).toMatchObject({ verdict: 'high', findings: [{ code: 'siwe_domain_mismatch' }] });
  });

  it('eth_signTypedData_v4: permit screened, wrong chain refused, signature recovers', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    const td = {
      domain: { name: 'USDG', version: '1', chainId: 4663, verifyingContract: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' },
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: ACCT0, spender: '0xde00000000000000000000000000000000000ae1', value: (2n ** 256n - 1n).toString(), nonce: '0', deadline: '99999999999' },
    };
    expect(await dapp(app, SITE, 'eth_signTypedData_v4', [ACCT0, JSON.stringify({ ...td, domain: { ...td.domain, chainId: 1 } })])).toMatchObject({ ok: true, data: { rpcError: { code: -32602 } } });
    const r = (await dapp(app, SITE, 'eth_signTypedData_v4', [ACCT0, JSON.stringify(td)])) as { ok: true; data: { pending: string } };
    const view = await call(app, 'walletRequest.get', { id: r.data.pending });
    expect(view.screening.verdict).toBe('caution');
    expect(view.screening.findings.map((f: { code: string }) => f.code)).toContain('unlimited_approval');
    const d = await call(app, 'walletRequest.decide', { id: r.data.pending, approve: true, maxFeeWei: '1000000000000000000' });
    const { EIP712Domain: _e, ...types } = td.types;
    expect(await recoverTypedDataAddress({ domain: td.domain as never, types, primaryType: 'Permit', message: td.message as never, signature: d.result })).toBe(ACCT0);
  });

  it('eth_sendTransaction: screened (unlimited approval, address poisoning), signed + broadcast only on approve; tx recovers', async () => {
    const { app, rpc } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await call(app, 'addressBook.add', { address: '0x5afe0000000000000000000000000000c0ffde30', label: 'Cold', confirmed: true });
    await connect(app, SITE);
    const approve = '0x095ea7b3' + '000000000000000000000000' + 'de00000000000000000000000000000000000ae1' + 'f'.repeat(64);
    const r1 = (await dapp(app, SITE, 'eth_sendTransaction', [{ from: ACCT0, to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: approve }])) as { ok: true; data: { pending: string } };
    const v1 = await call(app, 'walletRequest.get', { id: r1.data.pending });
    expect(v1.screening.verdict).toBe('caution');
    expect(v1.screening.decoded).toMatchObject({ kind: 'erc20_approve' });
    expect(v1.screening.findings.map((f: { code: string }) => f.code)).toContain('unlimited_approval');
    const r2 = (await dapp(app, SITE, 'eth_sendTransaction', [{ from: ACCT0, to: '0x5afe1234567890abcdef1234567890abcd12de30', value: '0x1' }])) as { ok: true; data: { pending: string } };
    const v2 = await call(app, 'walletRequest.get', { id: r2.data.pending });
    expect(v2.screening.findings.map((f: { code: string }) => f.code)).toContain('address_poisoning');
    expect(rpc.sent).toEqual([]); // nothing signed while pending
    await call(app, 'walletRequest.decide', { id: r2.data.pending, approve: false });
    expect(await poll(app, SITE, r2.data.pending)).toMatchObject({ ok: true, data: { status: 'done', rpcError: { code: 4001 } } });
    expect(rpc.sent).toEqual([]);
    const d = await call(app, 'walletRequest.decide', { id: r1.data.pending, approve: true, maxFeeWei: '1000000000000000000' });
    expect(rpc.sent).toHaveLength(1);
    expect(d.result).toBe(keccak256(rpc.sent[0]!));
    const tx = parseTransaction(rpc.sent[0]!);
    expect(tx).toMatchObject({ type: 'eip1559', chainId: 4663, nonce: 5, gas: 25_200n, maxPriorityFeePerGas: 100_000_000n, maxFeePerGas: 2_100_000_000n, to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: approve });
    expect(await recoverTransactionAddress({ serializedTransaction: rpc.sent[0]! as never })).toBe(ACCT0);
    // a tx for another chain than the site's, or from an unconnected account, is refused up front
    expect(await dapp(app, SITE, 'eth_sendTransaction', [{ from: ACCT0, to: ACCT1, chainId: '0x1' }])).toMatchObject({ ok: true, data: { rpcError: { code: -32602 } } });
    expect(await dapp(app, SITE, 'eth_sendTransaction', [{ from: ACCT1, to: ACCT0 }])).toMatchObject({ ok: true, data: { rpcError: { code: 4100 } } });
  });

  it('expired requests cannot be approved and fail closed to the page', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    const r = (await dapp(app, SITE, 'personal_sign', ['0x6869', ACCT0])) as { ok: true; data: { pending: string } };
    fx.advance(10 * 60_000 + 1);
    await expect(call(app, 'walletRequest.decide', { id: r.data.pending, approve: true, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'expired' });
    expect(await poll(app, SITE, r.data.pending)).toMatchObject({ ok: true, data: { status: 'done', rpcError: { code: 4001 } } });
    expect((await call(app, 'state.get')).walletRequests).toEqual([]);
  });

  it('a pending request survives a worker restart and still needs the window; a stuck "signing" one fails closed', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE);
    const r = (await dapp(app, SITE, 'personal_sign', ['0x6869', ACCT0])) as { ok: true; data: { pending: string } };
    const app2 = makeApp(fx, { wallet: { pollWaitMs: 0 } });
    expect(await poll(app2, SITE, r.data.pending)).toMatchObject({ ok: true, data: { status: 'pending' } });
    // simulate a worker that died mid-signing
    const k = 'omega.walletRequests';
    const st = fx.session.data.get(k) as { requests: { id: string; status: string; finishedAt?: number }[] };
    fx.session.data.set(k, { requests: st.requests.map((x) => (x.id === r.data.pending ? { ...x, status: 'signing', finishedAt: fx.now() } : x)) });
    await expect(call(app2, 'walletRequest.decide', { id: r.data.pending, approve: true, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
    fx.advance(2 * 60_000);
    expect(await poll(app2, SITE, r.data.pending)).toMatchObject({ ok: true, data: { status: 'done', rpcError: { code: 4900 } } });
  });

  it('approval windows are rate-limited per origin; switching chains is limited to supported networks', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    await connect(app, SITE); // 1 window
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await dapp(app, SITE, 'personal_sign', [`0x0${i}`, ACCT0]));
    expect(out.map((r) => ('data' in r && (r.data as { pending?: string }).pending ? 'window' : 'refused'))).toEqual(['window', 'window', 'refused', 'refused']);
    expect(fx.opened).toHaveLength(3);
    expect(await dapp(app, SITE, 'wallet_switchEthereumChain', [{ chainId: '0x89' }])).toMatchObject({ ok: true, data: { rpcError: { code: 4902 } } });
    expect(await dapp(app, SITE, 'wallet_switchEthereumChain', [{ chainId: '0x1' }])).toMatchObject({ ok: true, data: { result: null } });
    expect(await dapp(app, SITE, 'eth_chainId')).toMatchObject({ ok: true, data: { result: '0x1' } });
  });

  it('wallet and signing types are internal-only; content and external channels are refused', async () => {
    const { app, fx } = await setup({ mnemonic: TEST_MNEMONIC, site: [SITE] });
    const internalWallet = Object.keys(InternalRequests).filter((t) => /^wallet|^walletRequest|signLocal/.test(t));
    expect(internalWallet.length).toBeGreaterThanOrEqual(16);
    for (const t of internalWallet) {
      fx.advance(60_000); // stay under the content rate limit
      expect(await app.handle(msg(t, {}), contentSender(SITE), 'content')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
      expect(await app.handle(msg(t, {}), { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } }, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
    }
    expect(await app.handle(msg('dapp.rpc', { method: 'eth_accounts' }), internalSender, 'internal')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
  });
});

// ---------------------------------------------------------------- jobs.signLocal (offline, fake RPC)
describe('jobs.signLocal', () => {
  const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
  const transferData = ('0xa9059cbb' + '000000000000000000000000' + '70997970c51812dc3a010c7d01b50e0d17dc79c8' + (1000n).toString(16).padStart(64, '0')) as Hex;
  const job = (key: string, from = ACCT0) => ({
    kind: 'transfer',
    idempotencyKey: key,
    material: { chainId: 4663, from, to: USDG, recipient: ACCT1, assetId: `4663:${USDG}`, amountRaw: '1000', valueRaw: '0', calldataHash: keccak256(transferData) },
    tx: { to: USDG, data: transferData, value: '0', chainId: 4663 },
    summary: 'Send 0.001 USDG',
  });
  async function confirm(app: ReturnType<typeof makeApp>, key: string, from?: string) {
    const { job: j, digest } = await call(app, 'jobs.create', job(key, from));
    await call(app, 'jobs.event', { jobId: j.id, event: { type: 'OPEN_REVIEW' } });
    await call(app, 'jobs.event', { jobId: j.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
    return j.id as string;
  }

  it('signs only a reviewed job from an unlocked wallet account, broadcasts once, moves the job to submitted', async () => {
    const { app, rpc, fx } = await setup({ mnemonic: TEST_MNEMONIC });
    const { job: unreviewed } = await call(app, 'jobs.create', job('idem_sl_0000000000000000'));
    await expect(call(app, 'jobs.signLocal', { jobId: unreviewed.id, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
    const foreign = await confirm(app, 'idem_sl_0000000000000001', '0x000000000000000000000000000000000000dEaD');
    await expect(call(app, 'jobs.signLocal', { jobId: foreign, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'invalid_payload' });
    const jobId = await confirm(app, 'idem_sl_0000000000000002');
    await call(app, 'wallet.lock');
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'locked' });
    await call(app, 'wallet.unlock', { password: PASS });
    const { txHash } = await call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' });
    expect(rpc.sent).toHaveLength(1);
    expect(txHash).toBe(keccak256(rpc.sent[0]!));
    expect(await recoverTransactionAddress({ serializedTransaction: rpc.sent[0]! as never })).toBe(ACCT0);
    expect(parseTransaction(rpc.sent[0]!)).toMatchObject({ chainId: 4663, to: USDG, data: transferData });
    const listed = (await call(app, 'jobs.list')).find((x: { job: { id: string } }) => x.job.id === jobId);
    expect(listed.job).toMatchObject({ state: 'submitted', txHash });
    expect(fx.alarms.has('omega.poll')).toBe(true);
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toHaveLength(1);
    expect((await call(app, 'audit.list')).some((e: { text: string }) => /Signed in the Omega wallet/.test(e.text))).toBe(true);
  });

  it('quotes the maximum network fee read-only, and refuses to sign above the fee the user approved (EXT-10)', async () => {
    const { app, rpc } = await setup({ mnemonic: TEST_MNEMONIC });
    const jobId = await confirm(app, 'idem_sl_fee0000000000001');
    const q = await call(app, 'wallet.feeQuote', { jobId });
    expect(BigInt(q.maxFeeWei)).toBe(BigInt(q.gas) * BigInt(q.maxFeePerGas));
    expect(BigInt(q.maxPriorityFeePerGas)).toBeLessThanOrEqual(10_000_000_000n);
    expect(rpc.sent).toHaveLength(0);
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: (BigInt(q.maxFeeWei) - 1n).toString() })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toHaveLength(0);
    await expect(call(app, 'jobs.signLocal', { jobId })).rejects.toMatchObject({ code: 'invalid_payload' });
    const { txHash } = await call(app, 'jobs.signLocal', { jobId, maxFeeWei: q.maxFeeWei });
    expect(rpc.sent).toHaveLength(1);
    expect(txHash).toBe(keccak256(rpc.sent[0]!));
  });

  it('refuses when the stored transaction changed after review', async () => {
    const { app, rpc, fx } = await setup({ mnemonic: TEST_MNEMONIC });
    const jobId = await confirm(app, 'idem_sl_0000000000000003');
    const st = fx.local.data.get('omega.jobs') as { payloads: Record<string, { data: string; to: string; value: string }> };
    const evil = '0xa9059cbb' + '000000000000000000000000' + 'de00000000000000000000000000000000000ae1' + 'f'.repeat(64);
    fx.local.data.set('omega.jobs', { ...st, payloads: { ...st.payloads, [jobId]: { ...st.payloads[jobId]!, data: evil } } });
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
    fx.local.data.set('omega.jobs', { ...st, payloads: { ...st.payloads, [jobId]: { ...st.payloads[jobId]!, value: '1' } } });
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toEqual([]);
  });

  it('refuses a job that was already opened in the web-app handoff', async () => {
    const { app } = await setup({ mnemonic: TEST_MNEMONIC });
    const jobId = await confirm(app, 'idem_sl_0000000000000004');
    const h = await call(app, 'jobs.handoff', { jobId });
    const token = new URLSearchParams(h.url.split('#')[1]).get('t')!;
    await app.handle(msg('handoff.get', { jobId, token }), { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } }, 'external');
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('an RPC that answers for the wrong chain never receives a signed transaction', async () => {
    const { app, rpc } = await setup({ mnemonic: TEST_MNEMONIC, rpcChain: 1 });
    const jobId = await confirm(app, 'idem_sl_0000000000000005');
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: '1000000000000000000' })).rejects.toMatchObject({ code: 'unavailable' });
    expect(rpc.sent).toEqual([]);
  });
});
