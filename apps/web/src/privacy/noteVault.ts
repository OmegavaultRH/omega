/**
 * The encrypted notes file on this device: the shared NoteVault (@omega/privacy noteVault.ts) over IndexedDB, which
 * holds only ciphertext. Same functions as before the move, for the Privacy pages.
 */
import { createStateStore, memorySealedBackend, NoteVault, type SealedBackend, type VaultState } from '@omega/privacy';
import type { KdfParams } from '@omega/crypto';
import type { VaultContents } from './notes.ts';

export { memorySealedBackend, needsBackup, type SealedBackend, type VaultState } from '@omega/privacy';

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

export const noteVaultStore = createStateStore<VaultState>({ status: 'loading' });

let backend: SealedBackend | undefined;
/** Test hook: a fast KDF for unit tests only. Browsers use the OMGS default (Argon2id 19 MiB, t = 2). */
let kdfOverride: KdfParams | undefined;

export function sealedBackend(): SealedBackend {
  backend ??= typeof indexedDB !== 'undefined' ? indexedDbSealedBackend() : memorySealedBackend();
  return backend;
}

const vault = new NoteVault(sealedBackend, noteVaultStore, () => kdfOverride);

export function setSealedBackend(b: SealedBackend, kdf?: KdfParams): void {
  backend = b;
  kdfOverride = kdf;
  vault.reset();
}

export const loadNoteVault = (): Promise<void> => vault.load();
export const createNoteVault = (passphrase: string, now = Date.now()): Promise<void> => vault.create(passphrase, now);
export const unlockNoteVault = (passphrase: string): Promise<void> => vault.unlock(passphrase);
export const lockNoteVault = (): void => vault.lock();
/** Apply `f` and re-seal. Serialized: concurrent updates never overwrite each other. Throws when locked. */
export const updateNotes = (f: (c: VaultContents) => VaultContents, now = Date.now()): Promise<VaultContents> => vault.update(f, now);
/** The encrypted file as stored (for the backup download). It is useless without the passphrase. */
export const exportSealedNotes = (): Promise<string> => vault.exportSealed();
