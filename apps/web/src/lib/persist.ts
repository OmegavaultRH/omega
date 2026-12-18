/**
 * Namespaced localStorage persistence for NON-SENSITIVE state only (settings, job lifecycle, missions,
 * address book, watched address). Never keys, seeds, passphrases, signatures or notes: key containers live in
 * IndexedDB (see vault/keyStore.ts) and are encrypted.
 */
import type { z } from 'zod';

export const NS = 'omega.web.v1.';

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

const memory = new Map<string, string>();
const memoryKV: KV = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => void memory.set(k, v),
  removeItem: (k) => void memory.delete(k),
};

export function kv(): KV {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* storage disabled */
  }
  return memoryKV;
}

export function load<T>(key: string, schema: z.ZodType<T>, fallback: T, storage: KV = kv()): T {
  try {
    const raw = storage.getItem(NS + key);
    if (raw === null) return fallback;
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown, storage: KV = kv()): void {
  try {
    storage.setItem(NS + key, JSON.stringify(value));
  } catch {
    /* quota or disabled: state stays in memory */
  }
}

export function remove(key: string, storage: KV = kv()): void {
  try {
    storage.removeItem(NS + key);
  } catch {
    /* ignore */
  }
}

/** All keys this app owns (for diagnostics and "clear app data"). */
export function ownKeys(storage: KV = kv()): string[] {
  const out: string[] = [];
  try {
    const ls = storage as Storage;
    for (let i = 0; i < (ls.length ?? 0); i++) {
      const k = ls.key(i);
      if (k?.startsWith(NS)) out.push(k);
    }
  } catch {
    /* ignore */
  }
  return out;
}
