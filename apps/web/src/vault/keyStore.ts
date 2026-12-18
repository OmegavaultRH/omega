/**
 * Local key storage (docs/key-lifecycle.md §3 "web: IndexedDB"). Stores the ENCRYPTED OMGK container plus public
 * metadata. The plaintext seed never touches storage. Never synced, never exported in diagnostics.
 * The recovery kit is NOT stored here (it must not live next to device keys); it is only offered as a download.
 */
import { z } from 'zod';
import { fromBase64Url, toBase64Url } from '@omega/crypto';
import { createStore } from '../lib/store.ts';

export const DeviceKeySchema = z
  .object({
    keyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    label: z.string().min(1).max(64),
    chainId: z.number().int().positive(),
    role: z.literal(1),
    publicKey: z.string().min(10),
    container: z.string().min(10),
    createdAt: z.number().int(),
    vault: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
  })
  .strict();
export type DeviceKeyRecord = z.infer<typeof DeviceKeySchema>;

export interface KeyBackend {
  all(): Promise<DeviceKeyRecord[]>;
  put(r: DeviceKeyRecord): Promise<void>;
  delete(keyHash: string): Promise<void>;
}

export function memoryBackend(): KeyBackend {
  const m = new Map<string, DeviceKeyRecord>();
  return {
    all: async () => [...m.values()],
    put: async (r) => void m.set(r.keyHash, r),
    delete: async (k) => void m.delete(k),
  };
}

const DB = 'omega-web-keys';
const STORE = 'deviceKeys';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'keyHash' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

export function indexedDbBackend(): KeyBackend {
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
    async all() {
      const rows = (await tx('readonly', (s) => s.getAll())) as unknown[];
      return rows.map((r) => DeviceKeySchema.safeParse(r)).filter((r) => r.success).map((r) => r.data);
    },
    put: async (r) => void (await tx('readwrite', (s) => s.put(DeviceKeySchema.parse(r)))),
    delete: async (k) => void (await tx('readwrite', (s) => s.delete(k))),
  };
}

export const deviceKeysStore = createStore<{ loaded: boolean; keys: DeviceKeyRecord[]; error: string | null }>({ loaded: false, keys: [], error: null });

let backend: KeyBackend | undefined;
export function keyBackend(): KeyBackend {
  backend ??= typeof indexedDB !== 'undefined' ? indexedDbBackend() : memoryBackend();
  return backend;
}
export function setKeyBackend(b: KeyBackend): void {
  backend = b;
}

export async function reloadKeys(): Promise<void> {
  try {
    const keys = await keyBackend().all();
    keys.sort((a, b) => a.createdAt - b.createdAt);
    deviceKeysStore.set({ loaded: true, keys, error: null });
  } catch (e) {
    deviceKeysStore.set({ loaded: true, keys: [], error: (e as Error).message });
  }
}

export async function saveDeviceKey(input: { keyHash: `0x${string}`; label: string; chainId: number; publicKey: Uint8Array; container: Uint8Array; now?: number; vault?: `0x${string}` }): Promise<DeviceKeyRecord> {
  const rec: DeviceKeyRecord = {
    keyHash: input.keyHash.toLowerCase(),
    label: input.label,
    chainId: input.chainId,
    role: 1,
    publicKey: toBase64Url(input.publicKey),
    container: toBase64Url(input.container),
    createdAt: input.now ?? Date.now(),
    vault: input.vault ? input.vault.toLowerCase() : null,
  };
  await keyBackend().put(rec);
  await reloadKeys();
  return rec;
}

export async function setKeyVault(keyHash: string, vault: `0x${string}`): Promise<void> {
  const keys = await keyBackend().all();
  const k = keys.find((x) => x.keyHash === keyHash.toLowerCase());
  if (!k) return;
  await keyBackend().put({ ...k, vault: vault.toLowerCase() });
  await reloadKeys();
}

/** Same key under a new passphrase (the wallet password a words vault shares changed). Key hash stays. */
export async function replaceContainer(keyHash: string, container: Uint8Array): Promise<void> {
  const keys = await keyBackend().all();
  const k = keys.find((x) => x.keyHash === keyHash.toLowerCase());
  if (!k) return;
  await keyBackend().put({ ...k, container: toBase64Url(container) });
  await reloadKeys();
}

/** Explicit, warned deletion only (Settings → device key → Delete, with backup warning). */
export async function deleteDeviceKey(keyHash: string): Promise<void> {
  await keyBackend().delete(keyHash.toLowerCase());
  await reloadKeys();
}

export const containerBytes = (r: DeviceKeyRecord) => fromBase64Url(r.container);
export const publicKeyBytes = (r: DeviceKeyRecord) => fromBase64Url(r.publicKey);
