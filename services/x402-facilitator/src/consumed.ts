/**
 * Transaction hashes already used to pay (direct-transfer method): each on-chain transfer pays for exactly one settle.
 *
 * In process the check-and-add is synchronous (one event loop turn), so two concurrent settles of the same hash
 * cannot both pass. With a path, every consumed hash is appended to a JSON-lines file (written and fsynced before
 * the settle answers), and the file is read back at start, so a restart does not reopen old payments. On Railway the
 * file must live on a volume, otherwise a redeploy forgets it. Without a path the set lives in memory only.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ConsumedStore {
  has(key: string): boolean;
  /** Adds the key; false when it was already there (nothing written then). Throws when it cannot be persisted. */
  add(key: string, record?: Record<string, unknown>): boolean;
  readonly size: number;
  readonly persistent: boolean;
  close(): void;
}

export const consumedKey = (chainId: number, txHash: string) => `${chainId}:${txHash.toLowerCase()}`;

export function createConsumedStore(path?: string): ConsumedStore {
  const keys = new Set<string>();
  let fd: number | undefined;
  if (path) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const k = (JSON.parse(line) as { key?: unknown }).key;
          if (typeof k === 'string') keys.add(k);
        } catch {
          // A torn last line (crash mid-write) is skipped; every complete line before it counts.
        }
      }
    }
    fd = openSync(path, 'a', 0o600);
  }
  return {
    has: (k) => keys.has(k),
    add(k, record = {}) {
      if (keys.has(k)) return false;
      if (fd !== undefined) {
        // Written before the key counts as consumed in memory: a write failure leaves the payment unconsumed and the
        // settle fails, rather than delivering a resource that a restart would let someone pay for again.
        writeSync(fd, JSON.stringify({ key: k, at: new Date().toISOString(), ...record }) + '\n');
        fsyncSync(fd);
      }
      keys.add(k);
      return true;
    },
    get size() {
      return keys.size;
    },
    persistent: fd !== undefined,
    close() {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}
