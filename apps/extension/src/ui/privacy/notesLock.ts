/**
 * Locking the privacy notes from outside the Privacy screens, without loading them (red team EXT-N1).
 *
 * Decrypted notes live in the page that opened them: a side panel or dashboard tab can stay open for days. They lock
 * with "Lock now", when the wallet auto-locks, and after the same idle time as the wallet. notes.ts registers itself
 * here when it loads; before that there is nothing to lock. No dependencies, so the shell can import it eagerly.
 */
interface NotesLocker {
  lock(): void;
  unlocked(): boolean;
}

let current: NotesLocker | null = null;

export function registerNotesLocker(l: NotesLocker): void {
  current = l;
}

/** Lock this page's decrypted notes, if open. */
export function lockNotes(): void {
  if (current?.unlocked()) current.lock();
}

/** `touch()` on user input; `check()` on a timer locks the notes once `idleMs` passed without input. */
export function notesIdleLock(idleMs: number, now: () => number = Date.now): { touch(): void; check(): boolean } {
  let last = now();
  return {
    touch() {
      last = now();
    },
    check() {
      if (now() - last < idleMs || !current?.unlocked()) return false;
      lockNotes();
      return true;
    },
  };
}
