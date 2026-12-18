/**
 * Built-in web wallet keystore: encryption at rest (shared format), wrong password, tampered header, lock on idle and
 * at the absolute limit, backwards clock, storage hygiene. Keys are the public anvil test phrase or random synthetic keys.
 */
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress } from 'viem';
import { openSecrets, sealSecrets } from '@omega/crypto/hdwallet';
import { ABSOLUTE_LOCK_MS, WALLET_REMOVE_TEXT, WebKeystore, memoryStorage, recordContains, type WalletRecord } from './keystore.ts';

const PASS = 'correct horse battery staple';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk'; // public anvil/hardhat test phrase
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCT1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const FAST = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;

function setup() {
  let t = 1_000_000;
  const timers: { fn: () => void; at: number }[] = [];
  const storage = memoryStorage();
  const ks = new WebKeystore({
    storage,
    now: () => t,
    kdf: FAST,
    allowWeakKdf: true,
    setTimer: (fn, ms) => {
      const x = { fn, at: t + ms };
      timers.push(x);
      return x;
    },
    clearTimer: (x) => {
      const i = timers.indexOf(x as never);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  return {
    ks,
    storage,
    advance: async (ms: number) => {
      t += ms;
      for (const x of [...timers]) if (x.at <= t) {
        timers.splice(timers.indexOf(x), 1);
        x.fn();
      }
      await new Promise((r) => setTimeout(r, 0));
    },
    setTime: (v: number) => (t = v),
    time: () => t,
  };
}

describe('seal / open (shared format with the extension)', () => {
  it('round-trips, wrong password fails, a tampered header fails', async () => {
    const { ks, storage } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    const rec = storage.raw() as WalletRecord;
    expect(openSecrets(rec, PASS, { allowWeakKdf: true })).toEqual({ mnemonic: TEST_MNEMONIC, keys: [] });
    expect(() => openSecrets(rec, 'wrong password!!', { allowWeakKdf: true })).toThrow(expect.objectContaining({ code: 'bad_passphrase' }));
    // header fields are AAD: changing kind or a KDF parameter breaks decryption
    for (const bad of [{ ...rec, hasMnemonic: false }, { ...rec, kdf: { ...rec.kdf, t: 2 } }]) {
      await storage.write(bad);
      await ks.lock();
      await expect(ks.unlock(PASS)).rejects.toMatchObject({ code: 'bad_passphrase' });
    }
  });

  it('a record sealed by the shared helper (as the extension does) unlocks here', async () => {
    const { ks, storage } = setup();
    const sealed = sealSecrets({ mnemonic: TEST_MNEMONIC, keys: [] }, PASS, FAST);
    await storage.write({ ...sealed, accounts: [{ address: ACCT0, label: 'Account 1', kind: 'hd', index: 0 }], selected: ACCT0, backedUp: true, createdAt: 1, nextIndex: 1, idleMinutes: 15 });
    await ks.unlock(PASS);
    expect(ks.isUnlocked()).toBe(true);
  });

  it('refuses to unlock when the stored account list does not match the keys', async () => {
    const { ks, storage } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await ks.lock();
    const rec = storage.raw() as WalletRecord;
    await storage.write({ ...rec, accounts: [{ ...rec.accounts[0]!, address: ACCT1 }], selected: ACCT1 });
    await expect(ks.unlock(PASS)).rejects.toMatchObject({ code: 'internal' });
    expect(ks.isUnlocked()).toBe(false);
  });

  it('production default KDF is Argon2id 64 MiB, t=3', async () => {
    const storage = memoryStorage();
    const ks = new WebKeystore({ storage });
    await ks.importSecret(PASS, 'privateKey', generatePrivateKey());
    expect(ks.store.get().kdf).toBe('argon2id m=65536KiB t=3 p=1');
    ks.lockNow();
  }, 30_000);
});

describe('lifecycle', () => {
  it('create: 12 or 24 words, not backed up, unlocked; backup check needs three right words', async () => {
    const { ks } = setup();
    const words = await ks.create(PASS, 12);
    expect(words).toHaveLength(12);
    const v = ks.store.get();
    expect(v.exists && !v.locked && !v.backedUp && v.hasMnemonic).toBe(true);
    expect(await ks.backupVerify([{ index: 0, word: words[0]! }, { index: 5, word: 'zzz' }, { index: 11, word: words[11]! }])).toBe(false);
    await expect(ks.backupVerify([{ index: 0, word: words[0]! }, { index: 0, word: words[0]! }, { index: 1, word: words[1]! }])).rejects.toMatchObject({ code: 'invalid_payload' });
    expect(await ks.backupVerify([{ index: 0, word: words[0]! }, { index: 5, word: ` ${words[5]!.toUpperCase()} ` }, { index: 11, word: words[11]! }])).toBe(true);
    expect(ks.store.get().backedUp).toBe(true);
    await expect(ks.create(PASS)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('create with 24 words; short password refused', async () => {
    const { ks } = setup();
    await expect(ks.create('short')).rejects.toMatchObject({ code: 'invalid_payload' });
    expect((await ks.create(PASS, 24)).length).toBe(24);
  });

  it('import phrase: known address; accounts, select, rename; reveal needs the password', async () => {
    const { ks } = setup();
    await expect(ks.importSecret(PASS, 'mnemonic', 'test test test test test test test test test test test jonk')).rejects.toMatchObject({ code: 'invalid_payload' });
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    expect(ks.store.get().accounts[0]!.address).toBe(ACCT0);
    expect(ks.store.get().backedUp).toBe(true);
    const a = await ks.addAccount();
    expect(a.address).toBe(ACCT1);
    await ks.select(ACCT1);
    expect(ks.store.get().selected).toBe(ACCT1);
    await ks.rename(ACCT1, '  Savings\u0007 ');
    expect(ks.store.get().accounts[1]!.label).toBe('Savings');
    await expect(ks.revealPhrase('wrong password!!')).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect((await ks.revealPhrase(PASS)).join(' ')).toBe(TEST_MNEMONIC);
  });

  it('import private key; importKey adds a second one; signing works and recovers', async () => {
    const { ks } = setup();
    const k1 = generatePrivateKey();
    const k2 = generatePrivateKey();
    await expect(ks.importSecret(PASS, 'privateKey', '0x1234')).rejects.toMatchObject({ code: 'invalid_payload' });
    await ks.importSecret(PASS, 'privateKey', k1);
    await expect(ks.addAccount()).rejects.toMatchObject({ code: 'conflict' });
    await expect(ks.revealPhrase(PASS)).rejects.toMatchObject({ code: 'not_found' });
    const a2 = await ks.importKey(PASS, k2.slice(2));
    expect(a2.address).toBe(privateKeyToAccount(k2).address);
    await expect(ks.importKey(PASS, k2)).rejects.toMatchObject({ code: 'conflict' });
    const sig = await ks.withAccount(a2.address, (acct) => acct.signMessage({ message: 'hi' }));
    expect(await recoverMessageAddress({ message: 'hi', signature: sig })).toBe(a2.address);
    await ks.lock();
    await ks.unlock(PASS);
    expect(ks.store.get().accounts).toHaveLength(2);
  });

  it('change password: old one stops working, new one works', async () => {
    const { ks } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await expect(ks.changePassword('wrong password!!', 'a brand new password')).rejects.toMatchObject({ code: 'bad_passphrase' });
    await ks.changePassword(PASS, 'a brand new password');
    await ks.lock();
    await expect(ks.unlock(PASS)).rejects.toMatchObject({ code: 'bad_passphrase' });
    await ks.unlock('a brand new password');
    expect(ks.isUnlocked()).toBe(true);
  });

  it('remove needs the typed text, the backup acknowledgement and the password', async () => {
    const { ks, storage } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await expect(ks.remove(WALLET_REMOVE_TEXT, false, PASS)).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(ks.remove('remove', true, PASS)).rejects.toMatchObject({ code: 'invalid_payload' });
    // An unlocked session alone is not enough.
    await expect(ks.remove(WALLET_REMOVE_TEXT, true, '')).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.remove(WALLET_REMOVE_TEXT, true, 'not the password')).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect(storage.raw()).toBeDefined();
    await ks.remove(WALLET_REMOVE_TEXT, true, PASS);
    expect(storage.raw()).toBeUndefined();
    expect(ks.store.get().exists).toBe(false);
    expect(ks.isUnlocked()).toBe(false);
  });
});

describe('locking', () => {
  it('locks after the idle time; activity restarts it; signing while locked is refused', async () => {
    const { ks, advance } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    expect(ks.store.get().idleMinutes).toBe(15);
    await advance(14 * 60_000);
    expect(ks.isUnlocked()).toBe(true);
    ks.touch();
    await advance(14 * 60_000);
    expect(ks.isUnlocked()).toBe(true);
    await advance(60_001);
    expect(ks.isUnlocked()).toBe(false);
    expect(ks.store.get().locked).toBe(true);
    await expect(ks.withAccount(ACCT0, async () => 1)).rejects.toMatchObject({ code: 'locked' });
  });

  it('auto-lock time is configurable to the listed choices only', async () => {
    const { ks, advance } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await expect(ks.setIdleMinutes(7)).rejects.toMatchObject({ code: 'invalid_payload' });
    await ks.setIdleMinutes(1);
    await advance(61_000);
    expect(ks.store.get().locked).toBe(true);
  });

  it('absolute limit: locks even with constant activity', async () => {
    const { ks, advance } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    for (let t = 0; t < ABSOLUTE_LOCK_MS; t += 10 * 60_000) {
      ks.touch();
      await advance(10 * 60_000);
    }
    expect(ks.isUnlocked()).toBe(false);
  });

  it('a clock that goes backwards locks', async () => {
    const { ks, setTime, time } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    setTime(time() - 1000);
    expect(ks.isUnlocked()).toBe(false);
  });

  it('lockNow (pagehide) locks synchronously; a new keystore on the same storage starts locked (reload)', async () => {
    const { ks, storage } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    ks.lockNow();
    expect(ks.isUnlocked()).toBe(false);
    const again = new WebKeystore({ storage, kdf: FAST, allowWeakKdf: true });
    await again.refresh();
    expect(again.store.get().exists && again.store.get().locked).toBe(true);
  });

  it('wrong passwords back off after five tries', async () => {
    const { ks, advance } = setup();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await ks.lock();
    for (let i = 0; i < 5; i++) await expect(ks.unlock('wrong password!!')).rejects.toMatchObject({ code: 'bad_passphrase' });
    await expect(ks.unlock(PASS)).rejects.toMatchObject({ code: 'rate_limited' });
    await advance(1100);
    await ks.unlock(PASS);
    expect(ks.isUnlocked()).toBe(true);
  });
});

describe('storage hygiene', () => {
  it('the stored record never holds the phrase, a private key or the password', async () => {
    const { ks, storage } = setup();
    const k = generatePrivateKey();
    await ks.importSecret(PASS, 'mnemonic', TEST_MNEMONIC);
    await ks.importKey(PASS, k);
    const raw = storage.raw();
    for (const needle of ['test test', 'junk', k.slice(2), k.slice(2, 20), PASS]) expect(recordContains(raw, needle)).toBe(false);
  });
});
