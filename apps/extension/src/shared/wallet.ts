/**
 * Built-in EVM wallet: key material, encryption at rest, the unlocked session and auto-lock.
 *
 *   NONE ──create | import──▶ UNLOCKED ──lock | idle | 30 min absolute | browser exit──▶ LOCKED ──unlock(password)──▶ UNLOCKED
 *                                                                                           │
 *                                                       remove (typed confirm + backup ack) ┘──▶ NONE
 *
 * - storage.local holds `omega.wallet`: account metadata (addresses, labels, HD indices — public) and ONE AES-256-GCM
 *   ciphertext. Key = Argon2id(password, random 16-byte salt) via @omega/crypto deriveKek (DEVICE_KDF_DEFAULT,
 *   64 MiB t=3); 12-byte random nonce; the header (version, KDF params, salt, kind) is the AAD, so editing any of them
 *   makes decryption fail. Plaintext = JSON { mnemonic?: string, keys: hex[] } (imported raw keys).
 * - While unlocked, the plaintext is re-wrapped under a random 32-byte session key in storage.session (memory-backed,
 *   TRUSTED_CONTEXTS, cleared on browser exit), exactly like VaultSession. A suspended worker therefore does not force a
 *   re-unlock, and the password-derived key is never kept. Lock removes the session record.
 * - Never written to sync storage, never logged, never in audit text or the request ledger, never sent to a page.
 *   The phrase is returned to the UI only by `revealPhrase`, which needs the password again.
 * - JS strings (the phrase while it is being parsed) cannot be wiped; byte buffers are zeroed after use. This is not an
 *   enclave.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { DEVICE_KDF_DEFAULT, ROLE_DEVICE, fromBase64Url, passphraseMeetsPolicy, randomBytes, toBase64Url, wipe, type KdfParams } from '@omega/crypto';
import * as core from '@omega/crypto/hdwallet';
import { WalletCryptoError, kdfText, normalizeMnemonic, newMnemonic, parseSecrets, type WalletSecrets } from '@omega/crypto/hdwallet';
import { hexToBytes, bytesToHex, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { AlarmsApi } from '../platform/ext.ts';
import { ABSOLUTE_LOCK_MS_MAX, ALARM_WALLET_LOCK, WALLET_REMOVE_TEXT } from './constants.ts';
import { MessageError } from './messages.ts';
import { sessionExpired } from './vaultSession.ts';
import { WalletRecordSchema, WalletSessionSchema, WalletSlotSchema, WALLET_KEYS, type TypedStore, type WalletAccount, type WalletRecord, type WalletSessionRecord } from './store.ts';

export { HD_PATH_PREFIX, WALLET_FORMAT_VERSION, kdfText, normalizeMnemonic, newMnemonic, type WalletSecrets } from '@omega/crypto/hdwallet';
export const MAX_WALLET_ACCOUNTS = 50;
const SESSION_AD = new TextEncoder().encode('OMEGA/EXT/WALLET-SESSION/v1');

export interface WalletView {
  locked: boolean;
  lockExpiresAt: number | null;
  accounts: { address: string; label: string; kind: 'hd' | 'imported'; index?: number }[];
  selected: string | null;
  backedUp: boolean;
  hasMnemonic: boolean;
  kdf: string;
  createdAt: number;
}

// ------------------------------------------------------------------ pure helpers
// One implementation for the extension and the web app: packages/crypto/src/hdWallet.ts (tests and public vectors
// live there). Here its errors become MessageError with the same code, so behaviour and the stored format are unchanged.

const asMessageError =
  <A extends unknown[], R>(f: (...a: A) => R) =>
  (...a: A): R => {
    try {
      return f(...a);
    } catch (e) {
      if (e instanceof WalletCryptoError) throw new MessageError(e.code, e.message);
      throw e;
    }
  };

export const isValidMnemonic = core.isValidMnemonic;
export const addressOfKey = core.addressOfKey;
export const hdPrivateKey = asMessageError(core.hdPrivateKey);
export const hdAddress = asMessageError(core.hdAddress);
export const parsePrivateKey = asMessageError(core.parsePrivateKey);
export const sealSecrets = asMessageError(core.sealSecrets);
export const openSecrets = asMessageError(core.openSecrets);

// ------------------------------------------------------------------ store + session

export interface WalletDeps {
  local: TypedStore;
  session: TypedStore;
  alarms: AlarmsApi;
  now(): number;
  kdf?: KdfParams;
  allowWeakKdf?: boolean;
}

export class WalletStore {
  constructor(private readonly d: WalletDeps) {}

  private get kdf(): KdfParams {
    return this.d.kdf ?? DEVICE_KDF_DEFAULT;
  }

  async record(): Promise<WalletRecord | undefined> {
    return this.d.local.read(WALLET_KEYS.wallet, WalletRecordSchema);
  }

  async requireRecord(): Promise<WalletRecord> {
    const r = await this.record();
    if (!r) throw new MessageError('not_found', 'no wallet on this device');
    return r;
  }

  async view(): Promise<WalletView | null> {
    const r = await this.record();
    if (!r) return null;
    const s = await this.liveSession();
    return {
      locked: !s,
      lockExpiresAt: s ? Math.min(s.lastActivity + s.idleMs, s.unlockedAt + s.absoluteMs) : null,
      accounts: r.accounts.map((a) => ({ address: a.address, label: a.label, kind: a.kind, ...(a.index !== undefined ? { index: a.index } : {}) })),
      selected: r.selected,
      backedUp: r.backedUp,
      hasMnemonic: r.hasMnemonic,
      kdf: kdfText(r.kdf),
      createdAt: r.createdAt,
    };
  }

  private checkPassword(password: string) {
    if (!passphraseMeetsPolicy(ROLE_DEVICE, password)) throw new MessageError('invalid_payload', 'use a password of at least 10 characters');
  }

  /** New wallet with a fresh 24-word phrase. Not backed up yet. Leaves it unlocked. */
  async create(password: string, idleMs: number): Promise<WalletRecord> {
    return this.store({ mnemonic: newMnemonic(), keys: [] }, password, idleMs, false);
  }

  async importSecret(password: string, kind: 'mnemonic' | 'privateKey', secret: string, idleMs: number): Promise<WalletRecord> {
    if (kind === 'mnemonic') {
      const n = normalizeMnemonic(secret);
      if (!isValidMnemonic(n)) throw new MessageError('invalid_payload', 'that is not a valid 12 or 24 word recovery phrase (English word list, checksum checked)');
      return this.store({ mnemonic: n, keys: [] }, password, idleMs, true);
    }
    return this.store({ keys: [parsePrivateKey(secret)] }, password, idleMs, true);
  }

  private async store(secrets: WalletSecrets, password: string, idleMs: number, backedUp: boolean): Promise<WalletRecord> {
    this.checkPassword(password);
    if (await this.record()) throw new MessageError('conflict', 'a wallet already exists on this device; remove it first');
    const accounts: WalletAccount[] = secrets.mnemonic
      ? [{ address: hdAddress(secrets.mnemonic, 0), label: 'Account 1', kind: 'hd', index: 0 }]
      : secrets.keys.map((k, i) => ({ address: addressOfKey(hexToBytes(k)), label: `Imported ${i + 1}`, kind: 'imported' as const }));
    const sealed = sealSecrets(secrets, password, this.kdf);
    const rec: WalletRecord = { ...sealed, accounts, selected: accounts[0]?.address ?? null, backedUp, createdAt: this.d.now(), nextIndex: secrets.mnemonic ? 1 : 0 };
    await this.d.local.update(WALLET_KEYS.wallet, WalletSlotSchema, (cur) => {
      if ('ct' in cur) throw new MessageError('conflict', 'a wallet already exists on this device; remove it first');
      return { next: rec, result: undefined };
    });
    await this.openSession(secrets, idleMs);
    return rec;
  }

  /** Decrypt with the password, check the stored addresses still match the keys, then open a session. */
  async unlock(password: string, idleMs: number): Promise<void> {
    const r = await this.requireRecord();
    const secrets = openSecrets(r, password, { allowWeakKdf: !!this.d.allowWeakKdf });
    this.verifyAccounts(r, secrets);
    await this.openSession(secrets, idleMs);
  }

  private verifyAccounts(r: WalletRecord, s: WalletSecrets) {
    const imported = new Set(s.keys.map((k) => addressOfKey(hexToBytes(k)).toLowerCase()));
    for (const a of r.accounts) {
      const ok = a.kind === 'hd' ? !!s.mnemonic && a.index !== undefined && hdAddress(s.mnemonic, a.index).toLowerCase() === a.address.toLowerCase() : imported.has(a.address.toLowerCase());
      if (!ok) throw new MessageError('internal', 'the stored account list does not match the encrypted keys');
    }
  }

  private async openSession(secrets: WalletSecrets, idleMs: number): Promise<void> {
    const sessionKey = randomBytes(32);
    const nonce = randomBytes(12);
    const pt = new TextEncoder().encode(JSON.stringify(secrets));
    try {
      const wrapped = gcm(sessionKey, nonce, SESSION_AD).encrypt(pt);
      const t = this.d.now();
      const s: WalletSessionRecord = { sessionKey: toBase64Url(sessionKey), nonce: toBase64Url(nonce), wrapped: toBase64Url(wrapped), unlockedAt: t, lastActivity: t, idleMs: Math.min(idleMs, ABSOLUTE_LOCK_MS_MAX), absoluteMs: ABSOLUTE_LOCK_MS_MAX };
      await this.d.session.write(WALLET_KEYS.session, WalletSessionSchema, s);
      await this.schedule(s);
    } finally {
      wipe(sessionKey, pt);
    }
  }

  async liveSession(): Promise<WalletSessionRecord | undefined> {
    const s = await this.d.session.read(WALLET_KEYS.session, WalletSessionSchema);
    if (!s) return undefined;
    // Same rule as the device key, including the wall-clock rollback check (red team EXT-03).
    if (sessionExpired(s, this.d.now())) {
      await this.lock();
      return undefined;
    }
    return s;
  }

  async isUnlocked(): Promise<boolean> {
    return !!(await this.liveSession());
  }

  async touch(): Promise<void> {
    const s = await this.liveSession();
    if (!s) return;
    const next = { ...s, lastActivity: this.d.now() };
    await this.d.session.write(WALLET_KEYS.session, WalletSessionSchema, next);
    await this.schedule(next);
  }

  async setIdle(idleMs: number): Promise<void> {
    const s = await this.liveSession();
    if (!s) return;
    const next = { ...s, idleMs: Math.min(idleMs, ABSOLUTE_LOCK_MS_MAX), lastActivity: this.d.now() };
    await this.d.session.write(WALLET_KEYS.session, WalletSessionSchema, next);
    await this.schedule(next);
  }

  private async schedule(s: WalletSessionRecord) {
    await this.d.alarms.create(ALARM_WALLET_LOCK, { when: Math.min(s.lastActivity + s.idleMs, s.unlockedAt + s.absoluteMs) });
  }

  async lock(): Promise<void> {
    await this.d.session.remove(WALLET_KEYS.session);
    await this.d.alarms.clear(ALARM_WALLET_LOCK);
  }

  async onAlarm(): Promise<'locked' | 'rearmed' | 'none'> {
    const s = await this.d.session.read(WALLET_KEYS.session, WalletSessionSchema);
    if (!s) return 'none';
    if (sessionExpired(s, this.d.now())) {
      await this.lock();
      return 'locked';
    }
    await this.schedule(s);
    return 'rearmed';
  }

  /** Run `fn` with the unlocked secrets. Requires a live session. */
  private async withSecrets<T>(fn: (s: WalletSecrets) => T | Promise<T>): Promise<T> {
    const s = await this.liveSession();
    if (!s) throw new MessageError('locked', 'the wallet is locked');
    const key = fromBase64Url(s.sessionKey);
    let pt: Uint8Array | undefined;
    try {
      pt = gcm(key, fromBase64Url(s.nonce), SESSION_AD).decrypt(fromBase64Url(s.wrapped));
      const secrets = parseSecrets(pt);
      return await fn(secrets);
    } finally {
      wipe(key, pt);
    }
  }

  /** Run `fn` with a viem account for `address`. The derived address must equal the requested one. */
  async withAccount<T>(address: string, fn: (acct: PrivateKeyAccount) => Promise<T>): Promise<T> {
    const r = await this.requireRecord();
    const a = r.accounts.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new MessageError('not_found', 'that address is not an account of this wallet');
    return this.withSecrets(async (s) => {
      let pk: Uint8Array;
      if (a.kind === 'hd') {
        if (!s.mnemonic || a.index === undefined) throw new MessageError('internal', 'no recovery phrase for this account');
        pk = hdPrivateKey(s.mnemonic, a.index);
      } else {
        const k = s.keys.find((x) => addressOfKey(hexToBytes(x)).toLowerCase() === a.address.toLowerCase());
        if (!k) throw new MessageError('internal', 'imported key missing');
        pk = hexToBytes(k);
      }
      try {
        const acct = privateKeyToAccount(bytesToHex(pk));
        if (acct.address.toLowerCase() !== a.address.toLowerCase()) throw new MessageError('internal', 'derived key does not match the account');
        return await fn(acct);
      } finally {
        wipe(pk);
      }
    });
  }

  /**
   * Run `fn` with the unlocked wallet phrase, inside the worker (vault backup words derived from the wallet's own 24
   * words: src/shared/vaultWords.ts). Needs a live session. The phrase is never returned by this method's callers.
   */
  async withPhrase<T>(fn: (mnemonic: string) => T | Promise<T>): Promise<T> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new MessageError('not_found', 'this wallet was imported from a private key and has no recovery phrase');
    return this.withSecrets((s) => {
      if (!s.mnemonic) throw new MessageError('not_found', 'no recovery phrase stored');
      return fn(normalizeMnemonic(s.mnemonic));
    });
  }

  /** Requires the password again (not the session). */
  async revealPhrase(password: string): Promise<string[]> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new MessageError('not_found', 'this wallet was imported from a private key and has no recovery phrase');
    const s = openSecrets(r, password, { allowWeakKdf: !!this.d.allowWeakKdf });
    if (!s.mnemonic) throw new MessageError('not_found', 'no recovery phrase stored');
    return normalizeMnemonic(s.mnemonic).split(' ');
  }

  /** Exactly 3 distinct positions, compared here with the unlocked phrase (the UI never holds the answer key). */
  async backupVerify(answers: { index: number; word: string }[]): Promise<boolean> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new MessageError('not_found', 'no recovery phrase to verify');
    if (new Set(answers.map((a) => a.index)).size !== answers.length) throw new MessageError('invalid_payload', 'pick three different positions');
    const ok = await this.withSecrets((s) => {
      const words = normalizeMnemonic(s.mnemonic ?? '').split(' ');
      let diff = 0;
      for (const a of answers) {
        const want = words[a.index];
        if (want === undefined) return false;
        const got = a.word.normalize('NFKD').trim().toLowerCase();
        diff |= got === want ? 0 : 1;
      }
      return diff === 0;
    });
    if (ok && !r.backedUp) await this.patch((cur) => ({ ...cur, backedUp: true }));
    return ok;
  }

  private async patch(fn: (cur: WalletRecord) => WalletRecord): Promise<WalletRecord> {
    return this.d.local.update(WALLET_KEYS.wallet, WalletSlotSchema, (cur) => {
      if (!('ct' in cur)) throw new MessageError('not_found', 'no wallet on this device');
      const next = fn(cur as WalletRecord);
      return { next, result: next };
    });
  }

  async addAccount(label?: string): Promise<WalletAccount> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new MessageError('conflict', 'this wallet has no recovery phrase; import another private key instead');
    if (r.accounts.length >= MAX_WALLET_ACCOUNTS) throw new MessageError('conflict', `at most ${MAX_WALLET_ACCOUNTS} accounts`);
    const index = r.nextIndex;
    const address = await this.withSecrets((s) => hdAddress(s.mnemonic!, index));
    const acct: WalletAccount = { address, label: label?.trim() || `Account ${index + 1}`, kind: 'hd', index };
    await this.patch((cur) => (cur.nextIndex !== index ? cur : { ...cur, nextIndex: index + 1, accounts: [...cur.accounts, acct] }));
    return acct;
  }

  /** Adds a raw key to the encrypted blob: needs the password to re-encrypt (fresh salt and nonce). */
  async importKey(password: string, privateKey: string, label?: string): Promise<WalletAccount> {
    const r = await this.requireRecord();
    if (!(await this.isUnlocked())) throw new MessageError('locked', 'unlock the wallet first');
    if (r.accounts.length >= MAX_WALLET_ACCOUNTS) throw new MessageError('conflict', `at most ${MAX_WALLET_ACCOUNTS} accounts`);
    const key = parsePrivateKey(privateKey);
    const address = addressOfKey(hexToBytes(key));
    if (r.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase())) throw new MessageError('conflict', 'that account is already in this wallet');
    const s = openSecrets(r, password, { allowWeakKdf: !!this.d.allowWeakKdf });
    const next: WalletSecrets = { ...s, keys: [...s.keys, key] };
    const sealed = sealSecrets(next, password, this.kdf);
    const acct: WalletAccount = { address, label: label?.trim() || `Imported ${r.accounts.filter((a) => a.kind === 'imported').length + 1}`, kind: 'imported' };
    await this.patch((cur) => ({ ...cur, ...sealed, accounts: [...cur.accounts, acct] }));
    const live = await this.liveSession();
    await this.openSession(next, live?.idleMs ?? 5 * 60_000);
    return acct;
  }

  async select(address: string): Promise<WalletAccount> {
    let found: WalletAccount | undefined;
    await this.patch((cur) => {
      found = cur.accounts.find((a) => a.address.toLowerCase() === address.toLowerCase());
      if (!found) throw new MessageError('not_found', 'that address is not an account of this wallet');
      return { ...cur, selected: found.address };
    });
    return found!;
  }

  async rename(address: string, label: string): Promise<void> {
    await this.patch((cur) => {
      if (!cur.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase())) throw new MessageError('not_found', 'that address is not an account of this wallet');
      return { ...cur, accounts: cur.accounts.map((a) => (a.address.toLowerCase() === address.toLowerCase() ? { ...a, label: label.trim() } : a)) };
    });
  }

  async hasAccount(address: string): Promise<boolean> {
    const r = await this.record();
    return !!r?.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase());
  }

  async remove(confirmText: string, backupAcknowledged: boolean): Promise<void> {
    if (!backupAcknowledged) throw new MessageError('invalid_payload', 'backup warning not acknowledged');
    if (confirmText !== WALLET_REMOVE_TEXT) throw new MessageError('invalid_payload', `type "${WALLET_REMOVE_TEXT}" to confirm`);
    await this.requireRecord();
    await this.lock();
    await this.d.local.remove(WALLET_KEYS.wallet);
  }
}

