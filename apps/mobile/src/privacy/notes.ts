/**
 * The encrypted notes file on the phone: the shared NoteVault (@omega/privacy) over one file in the app's own storage
 * (<documents>/privacy/notes.omgs, written by src/privacy/device.ts). The file holds only the sealed notes (OMGS:
 * Argon2id + XChaCha20-Poly1305 under the user's notes passphrase), in the web app's and the extension's format, so a
 * backup moves between the Omega website, the extension and this app in every direction. The derived key stays in memory
 * only while the notes are unlocked; the notes lock again when the app locks.
 */
import { useSyncExternalStore } from 'react';
import { createStateStore, NoteVault, type SealedBackend, type VaultState } from '@omega/privacy';
import type { KdfParams } from '@omega/crypto';

/** OMGS backups are base64url; the web app accepts 60 … 6 000 000 characters. */
export const SEALED_RE = /^[A-Za-z0-9_-]{60,6000000}$/;

/** A text file (device: expo-file-system; tests: memory or a folder on disk). */
export interface TextFile {
  read(): Promise<string | null>;
  /** Replace the contents in one step (write a temporary file, then move it over). */
  write(v: string): Promise<void>;
  remove(): Promise<void>;
}

/** The sealed notes over a text file: only well-formed sealed text is read or written. */
export function fileSealedBackend(f: TextFile): SealedBackend {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async get() {
      const v = (await f.read())?.trim() ?? null;
      return v && SEALED_RE.test(v) ? v : null;
    },
    put(v: string) {
      const run = queue.then(async () => {
        if (!SEALED_RE.test(v)) throw new Error('Not a sealed notes file.');
        await f.write(v);
      });
      queue = run.catch(() => undefined);
      return run;
    },
    clear: () => f.remove(),
  };
}

let backend: SealedBackend | null = null;
let kdfOverride: KdfParams | undefined;
export const notesStore = createStateStore<VaultState>({ status: 'loading' });
export const notes = new NoteVault(
  () => {
    if (!backend) throw new Error('The notes file is not available.');
    return backend;
  },
  notesStore,
  () => kdfOverride,
);

/** Device start-up (device.ts) and tests (a memory file and a fast KDF). */
export function setNotesBackend(b: SealedBackend, kdf?: KdfParams): void {
  backend = b;
  kdfOverride = kdf;
  notes.reset();
}

export const hasNotesBackend = () => !!backend;

export function useNotes(): VaultState {
  return useSyncExternalStore(notesStore.subscribe, notesStore.get, notesStore.get);
}

/** The app locked (background or idle): the notes lock too, and their key leaves memory. */
export function lockNotesWithApp(): void {
  if (notesStore.get().status === 'unlocked') notes.lock();
}

export const saveNotes: NoteVault['update'] = (f, now) => notes.update(f, now);

/** A pasted or picked backup: the sealed text only (whitespace and a data-URL or file prefix are ignored). */
export function cleanBackupText(raw: string): string | null {
  const s = raw.replace(/\s+/g, '').replace(/^.*[,:]/, '');
  return SEALED_RE.test(s) ? s : null;
}
