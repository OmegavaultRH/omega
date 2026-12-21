/**
 * The encrypted notes file (privacy-pool note secrets, exit secrets, receive-code secrets, batch intents, the stealth
 * viewing key: VaultContents). Sealed with OMGS (Argon2id → XChaCha20-Poly1305, @omega/crypto sealed.ts) under a
 * passphrase the user picks; the derived key stays in memory only while unlocked. The storage backend only ever sees
 * ciphertext (web: IndexedDB; extension: storage.local). Nothing here goes to logs, diagnostics or any server.
 */
import { closeSealSession, createSealSession, fromBase64Url, openSealedJson, sealJson, toBase64Url, type KdfParams, type SealSession } from '@omega/crypto';
import { emptyContents, VaultContentsSchema, type VaultContents } from './notes.ts';

export interface SealedBackend {
  get(): Promise<string | null>;
  put(v: string): Promise<void>;
  clear(): Promise<void>;
}

export function memorySealedBackend(): SealedBackend {
  let v: string | null = null;
  return { get: async () => v, put: async (x) => void (v = x), clear: async () => void (v = null) };
}

export type VaultState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'locked' }
  | { status: 'unlocked'; contents: VaultContents }
  | { status: 'error'; error: string };

/** Same shape as the web app's createStore (usable with useSyncExternalStore). */
export interface StateStore<T> {
  get(): T;
  set(next: T | ((prev: T) => T)): void;
  subscribe(cb: () => void): () => void;
}

export function createStateStore<T>(initial: T): StateStore<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const v = typeof next === 'function' ? (next as (p: T) => T)(value) : next;
      if (Object.is(v, value)) return;
      value = v;
      for (const cb of [...subs]) cb();
    },
    subscribe(cb) {
      subs.add(cb);
      return () => void subs.delete(cb);
    },
  };
}

export type NotesUpdate = (f: (c: VaultContents) => VaultContents, now?: number) => Promise<VaultContents>;

/** One notes file. `backend` and `kdf` are read on every use, so a caller can swap them (tests). */
export class NoteVault {
  private session: SealSession | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  // Plain fields, no constructor parameter properties: Node's type stripping (the privacy e2e imports this) rejects them.
  private readonly backend: () => SealedBackend;
  readonly store: StateStore<VaultState>;
  private readonly kdf: () => KdfParams | undefined;

  constructor(
    backend: () => SealedBackend,
    store: StateStore<VaultState> = createStateStore<VaultState>({ status: 'loading' }),
    kdf: () => KdfParams | undefined = () => undefined,
  ) {
    this.backend = backend;
    this.store = store;
    this.kdf = kdf;
  }

  /** Forget the open session (the backend changed or the page is going away). */
  reset(): void {
    closeSealSession(this.session);
    this.session = null;
    this.store.set({ status: 'loading' });
  }

  async load(): Promise<void> {
    if (this.session) return;
    try {
      const exists = !!(await this.backend().get());
      // Created or unlocked while the file was being read: keep that state (an old answer must not lock it again).
      if (this.session) return;
      this.store.set({ status: exists ? 'locked' : 'none' });
    } catch (e) {
      this.store.set({ status: 'error', error: (e as Error).message });
    }
  }

  async create(passphrase: string, now = Date.now()): Promise<void> {
    if (await this.backend().get()) throw new Error('A notes file already exists on this device. Unlock it instead.');
    const s = createSealSession(passphrase, this.kdf());
    const contents = emptyContents(now);
    await this.backend().put(toBase64Url(sealJson(s, contents)));
    this.session = s;
    this.store.set({ status: 'unlocked', contents });
  }

  async unlock(passphrase: string): Promise<void> {
    const raw = await this.backend().get();
    if (!raw) throw new Error('No notes file on this device.');
    const { value, session: s } = openSealedJson(fromBase64Url(raw), passphrase);
    const p = VaultContentsSchema.safeParse(value);
    if (!p.success) {
      closeSealSession(s);
      throw new Error('The notes file decrypted but its contents are not valid. Nothing was changed.');
    }
    closeSealSession(this.session);
    this.session = s;
    this.store.set({ status: 'unlocked', contents: p.data });
  }

  /**
   * Replace the file with a backup (a sealed export of this format). The backup is opened with its passphrase first:
   * a file that does not open, or does not hold valid notes, is refused and nothing changes.
   */
  async restore(sealed: string, passphrase: string): Promise<void> {
    const { value, session: s } = openSealedJson(fromBase64Url(sealed.trim()), passphrase);
    const p = VaultContentsSchema.safeParse(value);
    if (!p.success) {
      closeSealSession(s);
      throw new Error('The backup opened but its contents are not valid notes. Nothing was changed.');
    }
    await this.backend().put(sealed.trim());
    closeSealSession(this.session);
    this.session = s;
    this.store.set({ status: 'unlocked', contents: p.data });
  }

  lock(): void {
    closeSealSession(this.session);
    this.session = null;
    this.store.set({ status: 'locked' });
  }

  /** Apply `f` and re-seal. Serialized: concurrent updates never overwrite each other. Throws when locked. */
  readonly update: NotesUpdate = (f, now = Date.now()) => {
    const run = async () => {
      const st = this.store.get();
      if (st.status !== 'unlocked' || !this.session) throw new Error('Unlock your notes first.');
      const next = VaultContentsSchema.parse({ ...f(st.contents), changedAt: now });
      await this.backend().put(toBase64Url(sealJson(this.session, next)));
      this.store.set({ status: 'unlocked', contents: next });
      return next;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  };

  /** The encrypted file as stored (for the backup download). It is useless without the passphrase. */
  async exportSealed(): Promise<string> {
    const raw = await this.backend().get();
    if (!raw) throw new Error('No notes file on this device.');
    return raw;
  }
}

export const needsBackup = (c: VaultContents) => c.backedUpAt === null || c.backedUpAt < c.changedAt;
