/**
 * The encrypted notes file in the extension: the shared NoteVault (@omega/privacy) over one chrome.storage.local key,
 * which holds only the sealed file (OMGS: Argon2id + XChaCha20-Poly1305 under the user's notes passphrase). The format
 * is the web app's, so a backup (.omgs) moves between the Omega website and the extension both ways.
 *
 * Several extension pages may be open at once (popup, side panel, dashboard). A page writes only over the file it last
 * read or wrote (compare-and-set); if another page changed it in between, the write is refused and this page locks its
 * copy, so the user unlocks the newer file instead of a stale copy overwriting notes.
 */
import { useSyncExternalStore } from 'react';
import { createStateStore, NoteVault, type SealedBackend, type VaultState } from '@omega/privacy';
import type { KdfParams } from '@omega/crypto';
import type { StorageArea } from '../../platform/ext.ts';
import { KEYS } from '../../shared/store.ts';
import { registerNotesLocker } from './notesLock.ts';

export const NOTES_KEY = KEYS.privacyNotes;

export class NotesChangedElsewhere extends Error {
  constructor() {
    super('Your notes file was changed in another Omega window. Unlock it again to continue with the latest notes.');
    this.name = 'NotesChangedElsewhere';
  }
}

export interface ExtensionSealedBackend extends SealedBackend {
  /** True when `value` is what this page last read or wrote (a change event caused by this page itself). */
  isOwn(value: string | null): boolean;
}

/** OMGS backups are base64url; the web app accepts 60 … 6 000 000 characters. */
export const SEALED_RE = /^[A-Za-z0-9_-]{60,6000000}$/;

export function storageSealedBackend(area: StorageArea, key = NOTES_KEY): ExtensionSealedBackend {
  let last: string | null | undefined;
  // Change events arrive after the write that caused them, so a quick second write (create, then a chain sync) would
  // make the first event look foreign and lock this page. Remember this page's recent writes, not only the last one.
  const own: (string | null)[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const mine = (v: string | null) => {
    own.push(v);
    if (own.length > 8) own.shift();
  };
  const read = async (): Promise<string | null> => {
    const v = (await area.get(key))[key];
    return typeof v === 'string' && SEALED_RE.test(v) ? v : null;
  };
  return {
    async get() {
      last = await read();
      return last;
    },
    put(v: string) {
      // One write at a time from this page: two overlapping writes (a chain sync and a deposit) would otherwise see each
      // other's write as "changed elsewhere" and lock the page.
      const run = queue.then(async () => {
        if (!SEALED_RE.test(v)) throw new Error('Not a sealed notes file.');
        const cur = await read();
        if (last !== undefined && cur !== last) throw new NotesChangedElsewhere();
        await area.set({ [key]: v });
        last = v;
        mine(v);
      });
      queue = run.catch(() => undefined);
      return run;
    },
    async clear() {
      await area.remove(key);
      last = null;
      mine(null);
    },
    isOwn: (value) => value === last || own.includes(value),
  };
}

let backend: ExtensionSealedBackend | null = null;
let kdfOverride: KdfParams | undefined;
export const notesStore = createStateStore<VaultState>({ status: 'loading' });
export const notes = new NoteVault(() => (backend ??= storageSealedBackend(chrome.storage.local)), notesStore, () => kdfOverride);

// Red team EXT-N1: "Lock now", the wallet's auto-lock and the page idle timer lock these notes too (notesLock.ts).
registerNotesLocker({ lock: () => notes.lock(), unlocked: () => notesStore.get().status === 'unlocked' });

/** Tests: an in-memory area and a fast KDF. */
export function setNotesBackend(b: ExtensionSealedBackend, kdf?: KdfParams): void {
  backend = b;
  kdfOverride = kdf;
  notes.reset();
}

/** Lock this page's copy when another page writes the file (see the module comment). Returns the unsubscribe. */
export function watchNotesFile(): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return () => undefined;
  const fn = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area !== 'local' || !(NOTES_KEY in changes)) return;
    const v = changes[NOTES_KEY]!.newValue;
    if (backend?.isOwn(typeof v === 'string' ? v : null)) return;
    if (notesStore.get().status === 'unlocked') notes.lock();
    else void notes.load();
  };
  chrome.storage.onChanged.addListener(fn);
  return () => chrome.storage.onChanged.removeListener(fn);
}

export function useNotes(): VaultState {
  return useSyncExternalStore(notesStore.subscribe, notesStore.get, notesStore.get);
}

/** Apply `f` and re-seal. If another page wrote the file first, lock this copy and rethrow. */
export async function saveNotes(...a: Parameters<NoteVault['update']>) {
  try {
    return await notes.update(...a);
  } catch (e) {
    if (e instanceof NotesChangedElsewhere) notes.lock();
    throw e;
  }
}
