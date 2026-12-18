/**
 * Omega Wallet (built in): the web app's own EVM wallet, for people who do not use a wallet extension.
 *
 *   NONE ──create | import──▶ UNLOCKED ──lock | idle | absolute limit | tab closed or reloaded──▶ LOCKED ──unlock(password)──▶ UNLOCKED
 *                                                                                                   │
 *                                                              remove (typed confirm + backup ack) ┘──▶ NONE
 *
 * - IndexedDB (this origin) holds ONE record: account metadata (addresses, labels, HD indices: public) and ONE
 *   AES-256-GCM ciphertext made by the shared helpers in @omega/crypto/hdwallet (Argon2id 64 MiB t=3 → AES-256-GCM,
 *   header as AAD), the same format as the browser extension's wallet.
 * - While unlocked, the plaintext is re-wrapped under a random 32-byte session key that lives ONLY in this page's
 *   memory (a JS variable). It is never written to storage, so closing or reloading the tab locks the wallet. The
 *   password-derived key is never kept.
 * - Lock: on request, after `idleMinutes` without wallet activity, at an absolute limit after unlock, on a backwards
 *   clock, and on pagehide. Locking zeroes the session key and drops the wrapped blob.
 * - Secrets never go to localStorage, the job store, diagnostics or logs. The phrase reaches the UI only right after
 *   create (to write it down) and from `revealPhrase`, which needs the password again.
 * - JS strings cannot be wiped; byte buffers are zeroed after use.
 */
import { z } from 'zod';
import { DEVICE_KDF_DEFAULT, ROLE_DEVICE, passphraseProblem, wipe, type KdfParams } from '@omega/crypto';
import {
  WalletCryptoError,
  addressOfKey,
  hdAddress,
  hdPrivateKey,
  isValidMnemonic,
  kdfText,
  newMnemonic,
  normalizeMnemonic,
  openSecrets,
  parsePrivateKey,
  sealSecrets,
  unwrapSession,
  wrapSession,
  type WalletSecrets,
} from '@omega/crypto/hdwallet';
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createStore, type Store } from '../../lib/store.ts';

export const WALLET_REMOVE_TEXT = 'REMOVE WALLET';
export const IDLE_CHOICES_MIN = [1, 5, 15, 30, 60] as const;
export const IDLE_DEFAULT_MIN = 15;
/** However active you are, the wallet locks this long after an unlock. */
export const ABSOLUTE_LOCK_MS = 4 * 60 * 60_000;
export const MAX_ACCOUNTS = 50;
const SESSION_AD = new TextEncoder().encode('OMEGA/WEB/WALLET-SESSION/v1');

export type WalletErrorCode = 'locked' | 'not_found' | 'conflict' | 'invalid_payload' | 'bad_passphrase' | 'weak_kdf' | 'internal' | 'rate_limited';

export class WalletError extends Error {
  /** `detail`: the raw part (decoded revert, RPC text) for an expandable details line, never the headline. */
  constructor(readonly code: WalletErrorCode, message: string, readonly detail?: string) {
    super(message);
    this.name = 'WalletError';
  }
}

function mapCrypto<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof WalletCryptoError) throw new WalletError(e.code, e.code === 'bad_passphrase' ? 'Wrong password.' : e.message);
    throw e;
  }
}

const b64 = z.string().regex(/^[A-Za-z0-9_-]+$/);
export const AccountSchema = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), label: z.string().max(40), kind: z.enum(['hd', 'imported']), index: z.number().int().min(0).optional() });
export type WalletAccount = z.infer<typeof AccountSchema>;
export const RecordSchema = z.object({
  v: z.number().int(),
  kdf: z.object({ kind: z.literal('argon2id'), mKiB: z.number().int(), t: z.number().int(), p: z.number().int() }),
  salt: b64,
  nonce: b64,
  ct: b64,
  hasMnemonic: z.boolean(),
  accounts: z.array(AccountSchema).min(1).max(64),
  selected: z.string().nullable(),
  backedUp: z.boolean(),
  createdAt: z.number(),
  nextIndex: z.number().int().min(0),
  idleMinutes: z.number().int().min(1).max(60).default(IDLE_DEFAULT_MIN),
});
export type WalletRecord = z.infer<typeof RecordSchema>;

/** Where the encrypted record lives (IndexedDB in the browser, memory in tests). */
export interface RecordStorage {
  read(): Promise<unknown>;
  write(v: WalletRecord): Promise<void>;
  remove(): Promise<void>;
}

export function memoryStorage(): RecordStorage & { raw(): unknown } {
  let v: unknown;
  return {
    read: async () => (v === undefined ? undefined : structuredClone(v)),
    write: async (r) => void (v = structuredClone(r)),
    remove: async () => void (v = undefined),
    raw: () => v,
  };
}

const DB = 'omega-web-wallet';
const STORE = 'wallet';
const KEY = 'wallet';

export function indexedDbStorage(): RecordStorage {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
    });
  const tx = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const r = f(t.objectStore(STORE));
        t.oncomplete = () => resolve(r.result);
        t.onerror = () => reject(t.error ?? new Error('IndexedDB error'));
        t.onabort = () => reject(t.error ?? new Error('IndexedDB aborted'));
      });
    } finally {
      db.close();
    }
  };
  return {
    read: () => tx('readonly', (s) => s.get(KEY)),
    write: async (r) => void (await tx('readwrite', (s) => s.put(r, KEY))),
    remove: async () => void (await tx('readwrite', (s) => s.delete(KEY))),
  };
}

export interface WalletView {
  /** False until the stored record was read once. */
  loaded: boolean;
  exists: boolean;
  locked: boolean;
  /** When the wallet locks itself (ms epoch), while unlocked. */
  lockAt: number | null;
  accounts: readonly WalletAccount[];
  selected: string | null;
  backedUp: boolean;
  hasMnemonic: boolean;
  idleMinutes: number;
  kdf: string | null;
  createdAt: number | null;
  error: string | null;
}

const EMPTY: WalletView = { loaded: false, exists: false, locked: true, lockAt: null, accounts: [], selected: null, backedUp: false, hasMnemonic: false, idleMinutes: IDLE_DEFAULT_MIN, kdf: null, createdAt: null, error: null };

interface Session {
  key: Uint8Array;
  nonce: Uint8Array;
  wrapped: Uint8Array;
  unlockedAt: number;
  lastActivity: number;
  idleMs: number;
}

export interface KeystoreDeps {
  storage: RecordStorage;
  now?: () => number;
  /** Tests only: a fast KDF. Production is DEVICE_KDF_DEFAULT (Argon2id 64 MiB, t=3). */
  kdf?: KdfParams;
  allowWeakKdf?: boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** Wrong-password back-off: after 5 misses, wait 2^(n-5) s (at most 5 min) before the next try. */
function backoffMs(fails: number): number {
  return fails < 5 ? 0 : Math.min(5 * 60_000, 1000 * 2 ** (fails - 5));
}

export class WebKeystore {
  readonly store: Store<WalletView> = createStore<WalletView>(EMPTY);
  private session: Session | null = null;
  private timer: unknown = null;
  private fails = 0;
  private lastFailAt = 0;
  private readonly lockListeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(private readonly d: KeystoreDeps) {
    this.now = d.now ?? Date.now;
  }

  private get kdf(): KdfParams {
    return this.d.kdf ?? DEVICE_KDF_DEFAULT;
  }

  async record(): Promise<WalletRecord | undefined> {
    const raw = await this.d.storage.read();
    if (raw === undefined || raw === null) return undefined;
    const p = RecordSchema.safeParse(raw);
    if (!p.success) throw new WalletError('internal', 'The stored wallet could not be read. It was not changed.');
    return p.data;
  }

  private async requireRecord(): Promise<WalletRecord> {
    const r = await this.record();
    if (!r) throw new WalletError('not_found', 'There is no wallet in this browser.');
    return r;
  }

  /** Re-read the record and publish the view. */
  async refresh(): Promise<WalletView> {
    let r: WalletRecord | undefined;
    let error: string | null = null;
    try {
      r = await this.record();
    } catch (e) {
      error = (e as Error).message;
    }
    const s = this.liveSession();
    const view: WalletView = r
      ? {
          loaded: true,
          exists: true,
          locked: !s,
          lockAt: s ? Math.min(s.lastActivity + s.idleMs, s.unlockedAt + ABSOLUTE_LOCK_MS) : null,
          accounts: r.accounts,
          selected: r.selected,
          backedUp: r.backedUp,
          hasMnemonic: r.hasMnemonic,
          idleMinutes: r.idleMinutes,
          kdf: kdfText(r.kdf),
          createdAt: r.createdAt,
          error: null,
        }
      : { ...EMPTY, loaded: true, error };
    if (!r && s) this.wipeSession();
    this.store.set(view);
    return view;
  }

  // ------------------------------------------------------------------ session

  private expired(s: Session, t: number): boolean {
    // A clock that went backwards counts as expired (the idle/absolute checks could otherwise be dodged).
    return t < s.lastActivity || t < s.unlockedAt || t - s.lastActivity >= s.idleMs || t - s.unlockedAt >= ABSOLUTE_LOCK_MS;
  }

  private liveSession(): Session | null {
    const s = this.session;
    if (!s) return null;
    if (this.expired(s, this.now())) {
      this.wipeSession();
      this.publishLockAt();
      return null;
    }
    return s;
  }

  isUnlocked(): boolean {
    return !!this.liveSession();
  }

  private wipeSession() {
    if (this.session) wipe(this.session.key, this.session.wrapped);
    this.session = null;
    if (this.timer !== null) (this.d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  private schedule() {
    const s = this.session;
    if (this.timer !== null) (this.d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
    if (!s) return;
    const at = Math.min(s.lastActivity + s.idleMs, s.unlockedAt + ABSOLUTE_LOCK_MS);
    const ms = Math.max(0, Math.min(at - this.now(), 2 ** 31 - 1)) + 50;
    this.timer = (this.d.setTimer ?? ((f, m) => setTimeout(f, m)))(() => void this.checkExpiry(), ms);
  }

  /** Lock if a limit has passed (timer callback; also safe to call any time). */
  async checkExpiry(): Promise<boolean> {
    if (!this.session) return false;
    if (this.liveSession()) {
      this.schedule();
      return false;
    }
    await this.refresh();
    return true;
  }

  private openSession(secrets: WalletSecrets, idleMinutes: number) {
    this.wipeSession();
    const w = wrapSession(secrets, SESSION_AD);
    const t = this.now();
    this.session = { key: w.sessionKey, nonce: w.nonce, wrapped: w.wrapped, unlockedAt: t, lastActivity: t, idleMs: idleMinutes * 60_000 };
    this.schedule();
  }

  /** Wallet activity (a signature, an account change) restarts the idle timer. */
  touch(): void {
    const s = this.liveSession();
    if (!s) return;
    s.lastActivity = this.now();
    this.schedule();
    this.publishLockAt();
  }

  private publishLockAt() {
    const s = this.session;
    this.store.set((v) => ({ ...v, locked: !s, lockAt: s ? Math.min(s.lastActivity + s.idleMs, s.unlockedAt + ABSOLUTE_LOCK_MS) : null }));
  }

  /** Explicit lock (the Lock button): also told to the listeners, so other tabs lock too. */
  async lock(): Promise<void> {
    this.wipeSession();
    for (const l of [...this.lockListeners]) {
      try {
        l();
      } catch {
        /* a listener must not stop the lock */
      }
    }
    await this.refresh();
  }

  /** Called after each explicit lock() (not on idle, pagehide or lockNow). */
  onLock(l: () => void): () => void {
    this.lockListeners.add(l);
    return () => this.lockListeners.delete(l);
  }

  /** Synchronous lock for pagehide (no storage access). */
  lockNow(): void {
    this.wipeSession();
    this.publishLockAt();
  }

  private withSecrets<T>(fn: (s: WalletSecrets) => T): T {
    const s = this.liveSession();
    if (!s) throw new WalletError('locked', 'The wallet is locked. Unlock it with your password.');
    return fn(unwrapSession(s.key, s.nonce, s.wrapped, SESSION_AD));
  }

  // ------------------------------------------------------------------ lifecycle

  private checkPassword(password: string) {
    const problem = passphraseProblem(ROLE_DEVICE, password);
    if (problem) throw new WalletError('invalid_payload', problem);
  }

  /** New wallet with a fresh phrase (12 or 24 words). Returns the words so they can be written down. Leaves it unlocked. */
  async create(password: string, words: 12 | 24 = 12): Promise<string[]> {
    const mnemonic = newMnemonic(words);
    await this.store_({ mnemonic, keys: [] }, password, false);
    return mnemonic.split(' ');
  }

  async importSecret(password: string, kind: 'mnemonic' | 'privateKey', secret: string): Promise<void> {
    if (kind === 'mnemonic') {
      const n = normalizeMnemonic(secret);
      if (!isValidMnemonic(n)) throw new WalletError('invalid_payload', 'That is not a valid 12 or 24 word recovery phrase. Check the spelling and the order of the words.');
      return this.store_({ mnemonic: n, keys: [] }, password, true);
    }
    const key = mapCrypto(() => parsePrivateKey(secret));
    return this.store_({ keys: [key] }, password, true);
  }

  private async store_(secrets: WalletSecrets, password: string, backedUp: boolean): Promise<void> {
    this.checkPassword(password);
    if (await this.record()) throw new WalletError('conflict', 'A wallet already exists in this browser. Remove it first.');
    const accounts: WalletAccount[] = secrets.mnemonic
      ? [{ address: hdAddress(secrets.mnemonic, 0), label: 'Account 1', kind: 'hd', index: 0 }]
      : secrets.keys.map((k, i) => ({ address: addressOfKey(hexToBytes(k)), label: `Imported ${i + 1}`, kind: 'imported' as const }));
    const sealed = mapCrypto(() => sealSecrets(secrets, password, this.kdf));
    const rec: WalletRecord = { ...sealed, accounts, selected: accounts[0]!.address, backedUp, createdAt: this.now(), nextIndex: secrets.mnemonic ? 1 : 0, idleMinutes: IDLE_DEFAULT_MIN };
    await this.d.storage.write(rec);
    this.openSession(secrets, rec.idleMinutes);
    await this.refresh();
  }

  /**
   * Every password check (unlock, reveal, change password, import key, remove) goes through here and shares one
   * wrong-password back-off, so no screen can be used to guess faster than the unlock screen.
   */
  private openWithPassword(r: WalletRecord, password: string): WalletSecrets {
    const wait = this.lastFailAt + backoffMs(this.fails) - this.now();
    if (wait > 0) throw new WalletError('rate_limited', `Too many wrong passwords. Try again in ${Math.ceil(wait / 1000)} s.`);
    let secrets: WalletSecrets;
    try {
      secrets = mapCrypto(() => openSecrets(r, password, { allowWeakKdf: !!this.d.allowWeakKdf }));
    } catch (e) {
      if (e instanceof WalletError && e.code === 'bad_passphrase') {
        this.fails++;
        this.lastFailAt = this.now();
      }
      throw e;
    }
    this.fails = 0;
    return secrets;
  }

  /** Decrypt with the password, check the stored addresses still match the keys, then keep the secrets in memory. */
  async unlock(password: string): Promise<void> {
    const r = await this.requireRecord();
    const secrets = this.openWithPassword(r, password);
    this.verifyAccounts(r, secrets);
    this.openSession(secrets, r.idleMinutes);
    await this.refresh();
  }

  private verifyAccounts(r: WalletRecord, s: WalletSecrets) {
    const imported = new Set(s.keys.map((k) => addressOfKey(hexToBytes(k)).toLowerCase()));
    for (const a of r.accounts) {
      const ok = a.kind === 'hd' ? !!s.mnemonic && a.index !== undefined && hdAddress(s.mnemonic, a.index).toLowerCase() === a.address.toLowerCase() : imported.has(a.address.toLowerCase());
      if (!ok) throw new WalletError('internal', 'The stored account list does not match the encrypted keys. Nothing was unlocked.');
    }
  }

  /** Needs the password again (an unlocked session is not enough). */
  async revealPhrase(password: string): Promise<string[]> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new WalletError('not_found', 'This wallet was imported from a private key and has no recovery phrase.');
    const s = this.openWithPassword(r, password);
    if (!s.mnemonic) throw new WalletError('not_found', 'No recovery phrase is stored.');
    return normalizeMnemonic(s.mnemonic).split(' ');
  }

  /** Three different positions, checked against the unlocked phrase. Marks the wallet backed up when all match. */
  async backupVerify(answers: { index: number; word: string }[]): Promise<boolean> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new WalletError('not_found', 'There is no recovery phrase to check.');
    if (answers.length !== 3 || new Set(answers.map((a) => a.index)).size !== 3) throw new WalletError('invalid_payload', 'Pick three different positions.');
    const ok = this.withSecrets((s) => {
      const words = normalizeMnemonic(s.mnemonic ?? '').split(' ');
      let diff = 0;
      for (const a of answers) {
        const want = words[a.index];
        if (want === undefined) return false;
        diff |= a.word.normalize('NFKD').trim().toLowerCase() === want ? 0 : 1;
      }
      return diff === 0;
    });
    if (ok && !r.backedUp) await this.patch((cur) => ({ ...cur, backedUp: true }));
    return ok;
  }

  private async patch(fn: (cur: WalletRecord) => WalletRecord): Promise<WalletRecord> {
    const cur = await this.requireRecord();
    const next = RecordSchema.parse(fn(cur));
    await this.d.storage.write(next);
    await this.refresh();
    return next;
  }

  async addAccount(label?: string): Promise<WalletAccount> {
    const r = await this.requireRecord();
    if (!r.hasMnemonic) throw new WalletError('conflict', 'This wallet has no recovery phrase. Import another private key instead.');
    if (r.accounts.length >= MAX_ACCOUNTS) throw new WalletError('conflict', `At most ${MAX_ACCOUNTS} accounts.`);
    const index = r.nextIndex;
    const address = this.withSecrets((s) => hdAddress(s.mnemonic!, index));
    const acct: WalletAccount = { address, label: cleanLabel(label) || `Account ${index + 1}`, kind: 'hd', index };
    await this.patch((cur) => ({ ...cur, nextIndex: index + 1, accounts: [...cur.accounts, acct] }));
    this.touch();
    return acct;
  }

  /** Adds a raw key to the encrypted record: needs the password to re-encrypt (fresh salt and nonce). */
  async importKey(password: string, privateKey: string, label?: string): Promise<WalletAccount> {
    const r = await this.requireRecord();
    if (!this.isUnlocked()) throw new WalletError('locked', 'Unlock the wallet first.');
    if (r.accounts.length >= MAX_ACCOUNTS) throw new WalletError('conflict', `At most ${MAX_ACCOUNTS} accounts.`);
    const key = mapCrypto(() => parsePrivateKey(privateKey));
    const address = addressOfKey(hexToBytes(key));
    if (r.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase())) throw new WalletError('conflict', 'That account is already in this wallet.');
    const s = this.openWithPassword(r, password);
    const next: WalletSecrets = { ...s, keys: [...s.keys, key] };
    const sealed = mapCrypto(() => sealSecrets(next, password, this.kdf));
    const acct: WalletAccount = { address, label: cleanLabel(label) || `Imported ${r.accounts.filter((a) => a.kind === 'imported').length + 1}`, kind: 'imported' };
    await this.patch((cur) => ({ ...cur, ...sealed, accounts: [...cur.accounts, acct] }));
    this.openSession(next, r.idleMinutes);
    await this.refresh();
    return acct;
  }

  /** New password: decrypt with the old one, re-encrypt (fresh salt and nonce) with the new one. */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    this.checkPassword(newPassword);
    const r = await this.requireRecord();
    const s = this.openWithPassword(r, oldPassword);
    this.verifyAccounts(r, s);
    const sealed = mapCrypto(() => sealSecrets(s, newPassword, this.kdf));
    await this.patch((cur) => ({ ...cur, ...sealed }));
  }

  async select(address: string): Promise<WalletAccount> {
    const r = await this.requireRecord();
    const a = r.accounts.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new WalletError('not_found', 'That address is not an account of this wallet.');
    await this.patch((cur) => ({ ...cur, selected: a.address }));
    return a;
  }

  async rename(address: string, label: string): Promise<void> {
    const l = cleanLabel(label);
    if (!l) throw new WalletError('invalid_payload', 'Give the account a name.');
    await this.patch((cur) => {
      if (!cur.accounts.some((a) => a.address.toLowerCase() === address.toLowerCase())) throw new WalletError('not_found', 'That address is not an account of this wallet.');
      return { ...cur, accounts: cur.accounts.map((a) => (a.address.toLowerCase() === address.toLowerCase() ? { ...a, label: l } : a)) };
    });
  }

  async setIdleMinutes(min: number): Promise<void> {
    if (!(IDLE_CHOICES_MIN as readonly number[]).includes(min)) throw new WalletError('invalid_payload', 'Pick one of the listed times.');
    await this.patch((cur) => ({ ...cur, idleMinutes: min }));
    const s = this.liveSession();
    if (s) {
      s.idleMs = min * 60_000;
      s.lastActivity = this.now();
      this.schedule();
      this.publishLockAt();
    }
  }

  /** Needs the password too: an unlocked session (or someone at an unlocked screen) cannot delete the wallet alone. */
  async remove(confirmText: string, backupAcknowledged: boolean, password: string): Promise<void> {
    if (!backupAcknowledged) throw new WalletError('invalid_payload', 'Confirm that you have your recovery phrase or private key first.');
    if (confirmText.trim() !== WALLET_REMOVE_TEXT) throw new WalletError('invalid_payload', `Type ${WALLET_REMOVE_TEXT} to confirm.`);
    if (typeof password !== 'string' || !password) throw new WalletError('bad_passphrase', 'Type your password.');
    const r = await this.requireRecord();
    this.openWithPassword(r, password);
    this.wipeSession();
    await this.d.storage.remove();
    await this.refresh();
  }

  /** Run `fn` with a viem account for `address` (must be an account of this wallet). Needs the unlocked session. */
  async withAccount<T>(address: string, fn: (acct: PrivateKeyAccount) => Promise<T>): Promise<T> {
    const r = await this.requireRecord();
    const a = r.accounts.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new WalletError('not_found', 'That address is not an account of this wallet.');
    const pk = this.withSecrets((s) => {
      if (a.kind === 'hd') {
        if (!s.mnemonic || a.index === undefined) throw new WalletError('internal', 'No recovery phrase for this account.');
        return hdPrivateKey(s.mnemonic, a.index);
      }
      const k = s.keys.find((x) => addressOfKey(hexToBytes(x)).toLowerCase() === a.address.toLowerCase());
      if (!k) throw new WalletError('internal', 'The imported key is missing.');
      return hexToBytes(k);
    });
    try {
      const acct = privateKeyToAccount(bytesToHex(pk) as Hex);
      if (acct.address.toLowerCase() !== a.address.toLowerCase()) throw new WalletError('internal', 'The derived key does not match the account.');
      const out = await fn(acct);
      this.touch();
      return out;
    } finally {
      wipe(pk);
    }
  }
}

function cleanLabel(s: string | undefined): string {
  return (s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
}

/** For tests: is a string anywhere in a stored record? */
export function recordContains(raw: unknown, needle: string): boolean {
  return JSON.stringify(raw ?? null).includes(needle);
}

