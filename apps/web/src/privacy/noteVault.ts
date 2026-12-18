/**
 * The encrypted notes file on this device (same pattern as vault/keyStore.ts: IndexedDB holds only ciphertext).
 * Contents: note secrets, exit secrets of action-created notes, receive-code secrets, batch intents and the stealth
 * viewing key (VaultContents). Sealed with OMGS (Argon2id → XChaCha20-Poly1305, @omega/crypto sealed.ts) under a
 * passphrase the user picks; the derived key stays in memory only while unlocked. Nothing here goes to
 * localStorage, logs, diagnostics or any server.
 */
import { closeSealSession, createSealSession, fromBase64Url, openSealedJson, sealJson, toBase64Url, type KdfParams, type SealSession } from '@omega/crypto';
import { createStore } from '../lib/store.ts';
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

const DB = 'omega-web-notes';
const STORE = 'sealed';
const KEY = 'notes-v1';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

export function indexedDbSealedBackend(): SealedBackend {
  const tx = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await idb();
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const r = f(t.objectStore(STORE));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB error'));
    });
  };
  return {
    get: async () => ((await tx('readonly', (s) => s.get(KEY))) as string | undefined) ?? null,
    put: async (v) => void (await tx('readwrite', (s) => s.put(v, KEY))),
    clear: async () => void (await tx('readwrite', (s) => s.delete(KEY))),
  };
}

export type VaultState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'locked' }
  | { status: 'unlocked'; contents: VaultContents }
  | { status: 'error'; error: string };

export const noteVaultStore = createStore<VaultState>({ status: 'loading' });

let backend: SealedBackend | undefined;
let session: SealSession | null = null;
let queue: Promise<unknown> = Promise.resolve();
/** Test hook: a fast KDF for unit tests only. Browsers use the OMGS default (Argon2id 19 MiB, t = 2). */
let kdfOverride: KdfParams | undefined;

export function sealedBackend(): SealedBackend {
  backend ??= typeof indexedDB !== 'undefined' ? indexedDbSealedBackend() : memorySealedBackend();
  return backend;
}
export function setSealedBackend(b: SealedBackend, kdf?: KdfParams): void {
  backend = b;
  kdfOverride = kdf;
  closeSealSession(session);
  session = null;
  noteVaultStore.set({ status: 'loading' });
}

export async function loadNoteVault(): Promise<void> {
  if (session) return;
  try {
    noteVaultStore.set({ status: (await sealedBackend().get()) ? 'locked' : 'none' });
  } catch (e) {
    noteVaultStore.set({ status: 'error', error: (e as Error).message });
  }
}

export async function createNoteVault(passphrase: string, now = Date.now()): Promise<void> {
  if (await sealedBackend().get()) throw new Error('A notes file already exists on this device. Unlock it instead.');
  const s = createSealSession(passphrase, kdfOverride);
  const contents = emptyContents(now);
  await sealedBackend().put(toBase64Url(sealJson(s, contents)));
  session = s;
  noteVaultStore.set({ status: 'unlocked', contents });
}

export async function unlockNoteVault(passphrase: string): Promise<void> {
  const raw = await sealedBackend().get();
  if (!raw) throw new Error('No notes file on this device.');
  const { value, session: s } = openSealedJson(fromBase64Url(raw), passphrase);
  const p = VaultContentsSchema.safeParse(value);
  if (!p.success) {
    closeSealSession(s);
    throw new Error('The notes file decrypted but its contents are not valid. Nothing was changed.');
  }
  closeSealSession(session);
  session = s;
  noteVaultStore.set({ status: 'unlocked', contents: p.data });
}

export function lockNoteVault(): void {
  closeSealSession(session);
  session = null;
  noteVaultStore.set({ status: 'locked' });
}

/** Apply `f` and re-seal. Serialized: concurrent updates never overwrite each other. Throws when locked. */
export function updateNotes(f: (c: VaultContents) => VaultContents, now = Date.now()): Promise<VaultContents> {
  const run = async () => {
    const st = noteVaultStore.get();
    if (st.status !== 'unlocked' || !session) throw new Error('Unlock your notes first.');
    const next = VaultContentsSchema.parse({ ...f(st.contents), changedAt: now });
    await sealedBackend().put(toBase64Url(sealJson(session, next)));
    noteVaultStore.set({ status: 'unlocked', contents: next });
    return next;
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

/** The encrypted file as stored (for the backup download). It is useless without the passphrase. */
export async function exportSealedNotes(): Promise<string> {
  const raw = await sealedBackend().get();
  if (!raw) throw new Error('No notes file on this device.');
  return raw;
}

export const needsBackup = (c: VaultContents) => c.backedUpAt === null || c.backedUpAt < c.changedAt;
