/**
 * One phrase for wallet and vault on the phone: 24 words, no recovery file. The recovery key comes from the shared
 * @omega/crypto phraseVault.ts (same pinned key hash as the web app and the extension). Covers: new words checked by
 * typing three back, the wallet's own words, 12-word wallets refused, vault set-up with both proofs kept and the
 * one-tap activation call read back, recovery with the words, and the fee taken out of a withdrawal (Max).
 */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, keccak256 } from 'viem';
import { hexToBytes } from '@noble/hashes/utils.js';
import { possessionDigest, recoveryDigest, verifyVaultDigest } from '@omega/crypto';
import { VAULT_FACTORY_ABI, type VaultBuiltTx } from '@omega/security';
import type { ReadClient } from '@omega/chain';
import { NOT_24_WORDS, PENDING_WORDS_TTL_MS, PhoneVaultWords, WORDS_EXPIRED, WORDS_NOT_CHECKED, WORDS_WRONG_VAULT, wordCheckPositions } from '../src/lib/vaultWords';
import { activationReview, prepareVaultCreate } from '../src/lib/vaultCreate';
import { allChecksPass, containerPossession, PHONE_VAULT_ABI, planPhoneWithdraw, planTotal, startPhoneRecovery, type PhoneVaultState } from '../src/lib/vaultPhone';
import { createDeviceKey } from '../src/lib/vaultSetup';

const P24 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const P12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** Pinned in packages/crypto (phraseVault.test.ts snapshot): the same words give the same vault key everywhere. */
const P24_KEY_4663 = '0xe39b0a729017fbf47be2123ae43a773618ca71556a53b16948153aae08e0a692';
const VAULT = '0x00000000000000000000000000000000000c0ffe' as const;
const FACTORY_V2 = '0x00000000000000000000000000000000000fac72' as const;
const OLD_FACTORY = '0x7f9886a33174c28678ada1aac27cb648c80aa331' as const;
const SENDER = '0x000000000000000000000000000000000000e3f2' as const;
const NOW = 1_900_000_000n;
const PASS = 'phone passphrase 22';
const WEAK = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;

type Auth = { password: string };
function words(opts: { wallet?: string; now?: () => number } = {}) {
  let t = 1_000;
  const seen: string[] = [];
  const w = new PhoneVaultWords<Auth>({
    now: opts.now ?? (() => t),
    walletPhrase: async (auth, fn) => {
      if (auth.password !== 'wallet password') throw new Error('Wrong password.');
      seen.push('opened');
      return fn(opts.wallet);
    },
  });
  return { w, seen, tick: (ms: number) => (t += ms) };
}

describe('vault backup words (memory only, 3 typed back)', () => {
  it('makes 24 words; refuses to sign before three are typed back; a wrong word does not pass', async () => {
    const { w } = words();
    const list = w.create();
    expect(list).toHaveLength(24);
    await expect(w.signPossession({ chainId: 4663, vault: VAULT }, `0x${'11'.repeat(32)}`, 'pending')).rejects.toThrow(WORDS_NOT_CHECKED);
    let k = 0;
    const pos = wordCheckPositions(24, () => [5, 5, 0, 23][k++ % 4]!);
    expect(pos).toEqual([0, 5, 23]);
    expect(new Set(pos).size).toBe(pos.length);
    expect(w.check([{ index: 0, word: list[0]! }, { index: 5, word: list[5]! }, { index: 9, word: `${list[9]}x` }])).toBe(false);
    expect(() => w.check([{ index: 0, word: list[0]! }, { index: 0, word: list[0]! }, { index: 1, word: list[1]! }])).toThrow(/different/);
    expect(w.check([{ index: 0, word: ` ${list[0]!.toUpperCase()} ` }, { index: 5, word: list[5]! }, { index: 23, word: list[23]! }])).toBe(true);
    const p = await w.signPossession({ chainId: 4663, vault: VAULT }, `0x${'11'.repeat(32)}`, 'pending');
    expect(p.keyHash).toBe(await w.recoveryKey(4663, { words: list.join(' ') }));
    expect(verifyVaultDigest(p.publicKey, hexToBytes(possessionDigest({ chainId: 4663, vault: VAULT }, 2, p.keyHash, `0x${'11'.repeat(32)}`).slice(2)), p.signature)).toBe(true);
  });

  it('forgets new words after 30 minutes and on clear (lock)', async () => {
    const a = words();
    a.w.create();
    a.tick(PENDING_WORDS_TTL_MS);
    expect(a.w.hasPending()).toBe(false);
    await expect(a.w.recoveryKey(4663, 'pending')).rejects.toThrow(WORDS_EXPIRED);
    const b = words();
    const l = b.w.create();
    b.w.check([0, 1, 2].map((index) => ({ index, word: l[index]! })));
    b.w.clear();
    await expect(b.w.recoveryKey(4663, 'pending')).rejects.toThrow(WORDS_EXPIRED);
  });

  it('the same 24 words give the pinned key (same as web and extension); wallet words and typed words agree', async () => {
    const { w, seen } = words({ wallet: P24 });
    expect(await w.recoveryKey(4663, { words: `  ${P24.toUpperCase()} ` })).toBe(P24_KEY_4663);
    expect(await w.recoveryKey(4663, { wallet: { password: 'wallet password' } })).toBe(P24_KEY_4663);
    expect(seen).toEqual(['opened']);
    await expect(w.recoveryKey(4663, { wallet: { password: 'nope' } })).rejects.toThrow(/Wrong password/);
  });

  it('refuses a 12-word or private-key wallet, and words that are not 24 valid words', async () => {
    await expect(words({ wallet: P12 }).w.recoveryKey(4663, { wallet: { password: 'wallet password' } })).rejects.toThrow(NOT_24_WORDS);
    await expect(words({}).w.recoveryKey(4663, { wallet: { password: 'wallet password' } })).rejects.toThrow(NOT_24_WORDS);
    await expect(words().w.recoveryKey(4663, { words: P12 })).rejects.toThrow(/24 words/);
    await expect(words().w.recoveryKey(4663, { words: P24.replace(/art$/, 'abandon') })).rejects.toThrow(/24 words/);
  });
});

describe('vault set-up on the phone: both proofs kept, one-tap activation', () => {
  const phone = createDeviceKey({ passphrase: PASS, chainId: 4663, kdf: WEAK, allowWeakKdf: true });
  // A read client that answers predictVault (no network): the predicted address is fixed.
  const calls: unknown[] = [];
  const rc = {
    client: {
      readContract: async (a: { functionName: string }) => {
        expect(a.functionName).toBe('predictVault');
        return VAULT;
      },
      call: async (c: unknown) => {
        calls.push(c);
        return { data: '0x' };
      },
    },
  } as unknown as ReadClient;

  async function setup(delaySeconds = 7n * 86_400n, factory: `0x${string}` = FACTORY_V2) {
    const { w } = words({ wallet: P24 });
    const recoveryKeyHash = await w.recoveryKey(4663, { wallet: { password: 'wallet password' } });
    return prepareVaultCreate({
      rc,
      chainId: 4663,
      factory,
      deviceKeyHash: phone.keyHash,
      delaySeconds,
      recoveryKeyHash,
      signDevice: async (d, ch) => containerPossession(phone.container, PASS, d, ch, { allowBelowPolicy: true }),
      signRecovery: (d, ch) => w.signPossession(d, ch, { wallet: { password: 'wallet password' } }),
    });
  }

  it('signs both proofs for the predicted vault and keeps only public data', async () => {
    const r = await setup();
    expect(r.predicted).toBe(VAULT);
    expect(r.create.recoveryKeyHash).toBe(P24_KEY_4663);
    expect(JSON.stringify(r.create)).not.toMatch(/abandon/);
    const d = { chainId: 4663, vault: VAULT };
    expect(verifyVaultDigest(hexToBytes(r.create.proofs.device.publicKey.slice(2)), hexToBytes(possessionDigest(d, 1, phone.keyHash, r.create.challengeHash).slice(2)), hexToBytes(r.create.proofs.device.signature.slice(2)))).toBe(true);
    expect(verifyVaultDigest(hexToBytes(r.create.proofs.recovery.publicKey.slice(2)), hexToBytes(possessionDigest(d, 2, P24_KEY_4663, r.create.challengeHash).slice(2)), hexToBytes(r.create.proofs.recovery.signature.slice(2)))).toBe(true);
  });

  it('"Activate vault" rebuilds the createVault call from the kept set-up (no words) and every check passes', async () => {
    const r = await setup();
    const a = await activationReview(rc, { chainId: 4663, sender: SENDER, predicted: r.predicted, deviceKeyHash: phone.keyHash, create: r.create, backup: 'wallet' });
    expect(calls.length).toBeGreaterThan(0);
    expect(allChecksPass(a.checks)).toBe(true);
    expect(a.tx.to).toBe(FACTORY_V2);
    expect(a.tx.value).toBe(0n);
    const dec = decodeFunctionData({ abi: VAULT_FACTORY_ABI, data: a.tx.data });
    expect(dec.functionName).toBe('createVault');
    const p = (dec.args as unknown as [{ recoveryDelay: bigint; device: { pubkey: `0x${string}` }; recovery: { pubkey: `0x${string}` } }])[0];
    expect(p.recoveryDelay).toBe(7n * 86_400n);
    expect(keccak256(p.device.pubkey)).toBe(phone.keyHash);
    expect(keccak256(p.recovery.pubkey)).toBe(P24_KEY_4663);
    // A kept record whose recovery proof was swapped fails the read-back.
    const other = createDeviceKey({ passphrase: PASS, chainId: 4663, kdf: WEAK, allowWeakKdf: true });
    const bad = { ...r.create, proofs: { ...r.create.proofs, recovery: { ...r.create.proofs.recovery, publicKey: `0x${Array.from(other.publicKey, (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}` } } };
    const b = await activationReview(rc, { chainId: 4663, sender: SENDER, predicted: r.predicted, deviceKeyHash: phone.keyHash, create: bad, backup: 'wallet' }, { simulate: false });
    expect(allChecksPass(b.checks)).toBe(false);
  });

  it('recovery wait "None" only on a factory that allows it', async () => {
    const r = await setup(0n);
    expect(r.create.recoveryDelay).toBe('0');
    await expect(setup(0n, OLD_FACTORY)).rejects.toThrow(/at least 2 days/);
  });
});

describe('recovery on a new phone with the 24 words', () => {
  const state = (over: Partial<PhoneVaultState> = {}) => ({ vault: VAULT, recoveryKeyHash: P24_KEY_4663 as `0x${string}`, recoveryNonce: 2n, pending: { newDeviceKeyHash: `0x${'00'.repeat(32)}` as `0x${string}`, executeAfter: 0n }, chainNow: NOW, ...over });

  it('signs the recovery with the words for a new phone key; every check passes', async () => {
    const { w } = words();
    const r = await w.withPhrase({ words: P24 }, (m) => startPhoneRecovery({ chainId: 4663, state: state(), words: m, devicePassphrase: 'new phone passphrase', deviceKdf: WEAK, allowWeakKdf: true }));
    expect(allChecksPass(r.checks)).toBe(true);
    expect(r.checks.some((c) => /this browser/.test(c.label))).toBe(false);
    const d = decodeFunctionData({ abi: PHONE_VAULT_ABI, data: r.tx.data });
    expect(d.functionName).toBe('initiateRecovery');
    const [, rec] = d.args as unknown as [unknown, { pubkey: `0x${string}`; signature: `0x${string}` }];
    expect(keccak256(rec.pubkey)).toBe(P24_KEY_4663);
    expect(verifyVaultDigest(hexToBytes(rec.pubkey.slice(2)), hexToBytes(recoveryDigest({ chainId: 4663, vault: VAULT }, P24_KEY_4663, r.request).slice(2)), hexToBytes(rec.signature.slice(2)))).toBe(true);
    expect(r.request.newDeviceKeyHash).toBe(r.device.keyHash);
  });

  it('other words are refused in plain English', async () => {
    const { w } = words();
    const other = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote';
    await expect(w.withPhrase({ words: other }, (m) => startPhoneRecovery({ chainId: 4663, state: state(), words: m, devicePassphrase: 'new phone passphrase', deviceKdf: WEAK, allowWeakKdf: true }))).rejects.toThrow(WORDS_WRONG_VAULT);
  });
});

describe('vault withdrawal: the Omega fee comes out of the amount', () => {
  const SINK = '0xb5f35aa91708c4f545b3510adaeb8b334f443a69' as const;
  const TO = '0x000000000000000000000000000000000000e3f3' as const;
  const base = { chainId: 4663, vault: VAULT, deviceKeyHash: `0x${'aa'.repeat(32)}` as `0x${string}`, asset: null, recipient: TO, nonce: 9n, expiry: NOW + 900n };

  it('Max: the whole balance leaves the vault, net to the recipient, fee to Omega at nonce + 1', () => {
    const balance = 123_456_789_012_345_678n;
    const p = planPhoneWithdraw({ ...base, amount: balance }, { bps: 10, deployed: true, sink: SINK });
    const fee = (balance * 10n) / 10_000n;
    expect(planTotal(p)).toBe(balance);
    expect(p.actions[0]!.amount).toBe(balance - fee);
    expect(p.actions[1]!.amount).toBe(fee);
    expect(p.actions[1]!.recipient.toLowerCase()).toBe(SINK);
    expect(p.actions.map((a) => a.nonce)).toEqual([9n, 10n]);
    expect(p.actions.every((a) => a.maxFee === 0n)).toBe(true);
  });

  it('no fee (one signature, full amount) before the fee table is live; refuses 0', () => {
    const p = planPhoneWithdraw({ ...base, amount: 5n }, { bps: 10, deployed: false });
    expect(p.actions).toHaveLength(1);
    expect(p.actions[0]!.amount).toBe(5n);
    // A fee that rounds to 0 is not charged: one signature, the whole amount to the recipient.
    const tiny = planPhoneWithdraw({ ...base, amount: 99n }, { bps: 100, deployed: true, sink: SINK });
    expect(tiny.actions).toHaveLength(1);
    expect(tiny.actions[0]!.amount).toBe(99n);
    expect(() => planPhoneWithdraw({ ...base, amount: 0n }, { bps: 10, deployed: true, sink: SINK })).toThrow(/above 0/);
  });
});

// Keep the type import used (the built transaction shape is the shared one).
export type _T = VaultBuiltTx;
