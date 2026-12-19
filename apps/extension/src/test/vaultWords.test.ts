import { describe, expect, it } from 'vitest';
import { buildRecoveryRequest, possessionDigest, recoveryDigest, recoveryKeyFromPhrase, verifyVaultDigest } from '@omega/crypto';
import { hexToBytes } from 'viem';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { InternalRequests, MUTATING, NO_LEDGER_PAYLOAD, parseRequest } from '../shared/messages.ts';
import { PENDING_WORDS_TTL_MS } from '../shared/vaultWords.ts';
import { KEYS } from '../shared/store.ts';

const PASS = 'correct horse battery';
const P24 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const P12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** Pinned in packages/crypto/src/__snapshots__/phraseVault.test.ts.snap: the extension must make the very same key. */
const P24_KEY_HASH_4663 = '0xe39b0a729017fbf47be2123ae43a773618ca71556a53b16948153aae08e0a692';
const VAULT = '0x1234567890abcdef1234567890abcdef12345678' as const;
const D = { chainId: 4663, vault: VAULT.toLowerCase() as `0x${string}` };
const CH = `0x${'11'.repeat(32)}` as const;

async function setup(opts: { wallet?: string } = {}) {
  const fx = makeEnv();
  const app = makeApp(fx);
  await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
  await call(app, 'vault.unlock', { passphrase: PASS });
  if (opts.wallet) await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: opts.wallet });
  const keyHash = (await call(app, 'state.get')).vault.keyHash as `0x${string}`;
  return { fx, app, keyHash };
}

async function newCheckedWords(app: Awaited<ReturnType<typeof setup>>['app']) {
  const { words } = await call<{ words: string[] }>(app, 'vault.words.new');
  const ok = await call(app, 'vault.words.check', { answers: [0, 7, 23].map((index) => ({ index, word: words[index]! })) });
  expect(ok).toEqual({ ok: true });
  return words;
}

describe('vault backup words: the same derivation as the web app', () => {
  it('the wallet’s own 24 words make the pinned recovery key (packages/crypto phraseVault)', async () => {
    const { app } = await setup({ wallet: P24 });
    const r = await call(app, 'vault.recoveryKey', { chainId: 4663, source: 'wallet' });
    expect(r).toEqual({ keyHash: P24_KEY_HASH_4663 });
    expect(recoveryKeyFromPhrase(P24, 4663).keyHash.toLowerCase()).toBe(P24_KEY_HASH_4663);
    // Typed words make the same key; another chain makes another.
    expect((await call(app, 'vault.recoveryKey', { chainId: 4663, source: { words: `  ${P24.toUpperCase()} ` } })).keyHash).toBe(P24_KEY_HASH_4663);
    expect((await call(app, 'vault.recoveryKey', { chainId: 46630, source: 'wallet' })).keyHash).not.toBe(P24_KEY_HASH_4663);
  });

  it('signs the createVault possession proof (role RECOVERY) with the wallet’s words', async () => {
    const { app } = await setup({ wallet: P24 });
    const r = await call(app, 'vault.signRecoveryPossession', { chainId: 4663, vault: VAULT, challengeHash: CH, source: 'wallet' });
    expect(Object.keys(r).sort()).toEqual(['keyHash', 'publicKey', 'signature']);
    expect(r.keyHash).toBe(P24_KEY_HASH_4663);
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(possessionDigest(D, 2, r.keyHash, CH)), hexToBytes(r.signature))).toBe(true);
    // Not a device proof (role 1).
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(possessionDigest(D, 1, r.keyHash, CH)), hexToBytes(r.signature))).toBe(false);
  });

  it('refuses a 12-word wallet and a locked wallet', async () => {
    const { app } = await setup({ wallet: P12 });
    await expect(call(app, 'vault.recoveryKey', { chainId: 4663, source: 'wallet' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(call(app, 'vault.signRecoveryPossession', { chainId: 4663, vault: VAULT, challengeHash: CH, source: 'wallet' })).rejects.toMatchObject({ code: 'conflict' });
    await call(app, 'wallet.lock');
    await expect(call(app, 'vault.recoveryKey', { chainId: 4663, source: 'wallet' })).rejects.toMatchObject({ code: 'locked' });
  });
});

describe('new backup words: shown once, checked, then used in the worker', () => {
  it('makes 24 valid words, needs three typed back before signing, then signs a possession proof', async () => {
    const { app } = await setup();
    const { words } = await call<{ words: string[] }>(app, 'vault.words.new');
    expect(words).toHaveLength(24);
    await expect(call(app, 'vault.signRecoveryPossession', { chainId: 4663, vault: VAULT, challengeHash: CH, source: 'pending' })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect(await call(app, 'vault.words.check', { answers: [{ index: 1, word: 'wrong' }, { index: 2, word: words[2] }, { index: 3, word: words[3] }] })).toEqual({ ok: false });
    await expect(call(app, 'vault.words.check', { answers: [{ index: 1, word: words[1] }, { index: 1, word: words[1] }, { index: 3, word: words[3] }] })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect(await call(app, 'vault.words.check', { answers: [{ index: 1, word: ` ${words[1]!.toUpperCase()} ` }, { index: 2, word: words[2] }, { index: 3, word: words[3] }] })).toEqual({ ok: true });
    const r = await call(app, 'vault.signRecoveryPossession', { chainId: 4663, vault: VAULT, challengeHash: CH, source: 'pending' });
    const expected = recoveryKeyFromPhrase(words.join(' '), 4663).keyHash.toLowerCase();
    expect(r.keyHash).toBe(expected);
    expect((await call(app, 'vault.recoveryKey', { chainId: 4663, source: 'pending' })).keyHash).toBe(expected);
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(possessionDigest(D, 2, r.keyHash, CH)), hexToBytes(r.signature))).toBe(true);
  });

  it('keeps the words only in session storage, wrapped, and forgets them on lock, on clear and after the time limit', async () => {
    const { app, fx } = await setup();
    const { words } = await call<{ words: string[] }>(app, 'vault.words.new');
    expect(fx.session.data.has(KEYS.pendingWords)).toBe(true);
    const raw = JSON.stringify([...fx.session.data.values()]) + JSON.stringify([...fx.local.data.values()]);
    expect(raw).not.toContain(words.slice(0, 3).join(' '));
    expect(fx.local.data.has(KEYS.pendingWords)).toBe(false);
    await call(app, 'vault.lock');
    expect(fx.session.data.has(KEYS.pendingWords)).toBe(false);
    await call(app, 'vault.unlock', { passphrase: PASS });
    await newCheckedWords(app);
    await call(app, 'vault.words.clear');
    await expect(call(app, 'vault.recoveryKey', { chainId: 4663, source: 'pending' })).rejects.toMatchObject({ code: 'expired' });
    await newCheckedWords(app);
    fx.advance(PENDING_WORDS_TTL_MS);
    await expect(call(app, 'vault.signRecoveryPossession', { chainId: 4663, vault: VAULT, challengeHash: CH, source: 'pending' })).rejects.toMatchObject({ code: 'expired' });
  });
});

describe('recovery with the 24 words', () => {
  it('signs a recovery request to this browser’s device key that verifies', async () => {
    const { app, keyHash, fx } = await setup();
    const req = buildRecoveryRequest({ newDeviceKeyHash: keyHash, recoveryNonce: 2n, nowSeconds: BigInt(Math.floor(fx.now() / 1000)) });
    const wire = { newDeviceKeyHash: req.newDeviceKeyHash, challengeHash: req.challengeHash, recoveryNonce: req.recoveryNonce.toString(), expiry: req.expiry.toString() };
    const r = await call(app, 'vault.signRecoveryRequest', { chainId: 4663, vault: VAULT, recoveryKeyHash: P24_KEY_HASH_4663, request: wire, source: { words: P24 } });
    expect(Object.keys(r).sort()).toEqual(['digest', 'keyHash', 'publicKey', 'signature']);
    expect(r.digest).toBe(recoveryDigest(D, P24_KEY_HASH_4663, req));
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(r.digest), hexToBytes(r.signature))).toBe(true);
  });

  it('refuses another device key, the wrong words, 23 words and a long-lived request', async () => {
    const { app, keyHash, fx } = await setup({ wallet: P24 });
    const now = BigInt(Math.floor(fx.now() / 1000));
    const mk = (over: Partial<{ newDeviceKeyHash: string; expiry: string }> = {}) => {
      const q = buildRecoveryRequest({ newDeviceKeyHash: keyHash, recoveryNonce: 0n, nowSeconds: now });
      return { newDeviceKeyHash: q.newDeviceKeyHash, challengeHash: q.challengeHash, recoveryNonce: '0', expiry: q.expiry.toString(), ...over };
    };
    const base = { chainId: 4663, vault: VAULT, recoveryKeyHash: P24_KEY_HASH_4663 };
    await expect(call(app, 'vault.signRecoveryRequest', { ...base, request: mk({ newDeviceKeyHash: `0x${'cd'.repeat(32)}` }), source: { words: P24 } })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'vault.signRecoveryRequest', { ...base, request: mk({ expiry: (now + 86_400n).toString() }), source: { words: P24 } })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'vault.signRecoveryRequest', { ...base, request: mk(), source: { words: P24.split(' ').slice(0, 23).join(' ') } })).rejects.toThrow(/24 words/);
    await expect(call(app, 'vault.signRecoveryRequest', { ...base, recoveryKeyHash: `0x${'ab'.repeat(32)}`, request: mk(), source: { words: P24 } })).rejects.toThrow(/not the backup words/);
    // The wallet's own words work too (a wallet imported on a new browser with the same 24 words).
    const r = await call(app, 'vault.signRecoveryRequest', { ...base, request: mk(), source: 'wallet' });
    expect(r.keyHash).toBe(P24_KEY_HASH_4663);
  });
});

describe('message rules for the words', () => {
  it('internal only, never cached, typed shapes', () => {
    for (const t of ['vault.words.new', 'vault.words.check', 'vault.recoveryKey', 'vault.signRecoveryPossession', 'vault.signRecoveryRequest'] as const) {
      expect(NO_LEDGER_PAYLOAD.has(t)).toBe(true);
      expect(() => parseRequest({ v: 1, id: 'abcdefgh', type: t, payload: {} }, 'content')).toThrow(/not allowed/);
      expect(() => parseRequest({ v: 1, id: 'abcdefgh', type: t, payload: {} }, 'external')).toThrow(/not allowed/);
    }
    // vault.words.new is never recorded, so a replay can not hand the words out from the ledger.
    expect(MUTATING.has('vault.words.new')).toBe(false);
    expect(() => InternalRequests['vault.signRecoveryPossession'].parse({ chainId: 4663, vault: VAULT, challengeHash: CH, source: { words: P24 } })).toThrow();
  });
});
