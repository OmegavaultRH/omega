/**
 * Proving keys for in-browser proving (privacy pools on a live network). The circuit wasm, the final zkey and the
 * verification key of each circuit are served from this app's own origin (default /privacy/keys/, written by
 * apps/web/scripts/privacy-keys.mjs from contracts/circuits/build) and listed in manifest.json with their sha256.
 * The keys are PLONK keys made from the public Hermez Powers of Tau (universal setup): no setup ceremony and no setup
 * secret; contracts/circuits/scripts/build.sh rebuilds the same bytes.
 *
 * Pinning: the build pins the manifest's own sha256 (web: VITE_PRIVACY_KEYS_SHA256; extension: computed at build time). The app refuses a manifest whose hash
 * differs and every file whose hash differs from the manifest, so a swapped or truncated file can never be used.
 * Without a pin there are no keys and private actions stay off ("not deployed").
 */
import { z } from 'zod';

export const CIRCUITS = ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'] as const;
export type CircuitId = (typeof CIRCUITS)[number];

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const FileEntry = z
  .object({ file: z.string().regex(/^[a-z_]{3,40}\.[0-9a-f]{16}\.(wasm|zkey|vkey\.json)$/), sha256: hex64, bytes: z.number().int().positive().max(MAX_FILE_BYTES) })
  .strict();
const CircuitFiles = z.object({ wasm: FileEntry, zkey: FileEntry, vkey: FileEntry }).strict();
export const KeysManifestSchema = z
  .object({
    format: z.literal('omega-privacy-keys/v2'),
    chainId: z.number().int().positive(),
    setup: z.object({ kind: z.literal('plonk-universal'), ptau: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/), ptauBlake2b: z.string().regex(/^[0-9a-f]{128}$/) }).strict(),
    circuits: z.object({ withdraw_main: CircuitFiles, withdraw_pq_main: CircuitFiles, ragequit_main: CircuitFiles }).strict(),
  })
  .strict();
export type KeysManifest = z.infer<typeof KeysManifestSchema>;
export type KeyFile = z.infer<typeof FileEntry>;

export interface ProvingKeys {
  /** Same-origin path the files are served from, ending in '/'. */
  base: string;
  manifest: KeysManifest;
  manifestSha256: string;
}

export type KeysErrorCode = 'no_pin' | 'bad_pin' | 'unreachable' | 'hash_mismatch' | 'bad_manifest' | 'wrong_chain' | 'too_large';
export class KeysError extends Error {
  readonly code: KeysErrorCode;
  constructor(code: KeysErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'KeysError';
  }
}

/** A same-origin key path (web app): only an absolute path is accepted (CSP: connect-src 'self'). */
export function normalizeBase(raw: string | undefined): string {
  const s = (raw ?? '').trim();
  if (!s) return '/privacy/keys/';
  if (!/^\/[A-Za-z0-9._/-]{0,200}$/.test(s) || s.includes('..') || s.startsWith('//')) return '/privacy/keys/';
  return s.endsWith('/') ? s : `${s}/`;
}

/**
 * Key base on another origin (the extension downloads the web app's published keys): https only, no credentials,
 * no query or fragment. Every file is still checked against the pinned sha256, so the server is not trusted.
 */
export function remoteKeysBase(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if ((u.protocol !== 'https:' && !local) || u.username || u.password || u.search || u.hash || u.pathname.includes('..')) return null;
  return `${u.origin}${u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** GET `url` and return its bytes only if their sha256 is `sha256` (and the size is at most `maxBytes`). */
export async function fetchPinned(url: string, sha256: string, maxBytes = MAX_FILE_BYTES, fetchFn: typeof fetch = fetch): Promise<Uint8Array> {
  let r: Response;
  try {
    r = await fetchFn(url, { credentials: 'omit' });
  } catch {
    throw new KeysError('unreachable', `Could not download ${url}.`);
  }
  if (!r.ok) throw new KeysError('unreachable', `Could not download ${url} (HTTP ${r.status}).`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > maxBytes) throw new KeysError('too_large', `${url} is larger than expected.`);
  const got = await sha256Hex(bytes);
  if (got !== sha256.toLowerCase()) throw new KeysError('hash_mismatch', `${url} does not match its pinned fingerprint (sha256 ${got.slice(0, 12)}… instead of ${sha256.slice(0, 12)}…). It was not used.`);
  return bytes;
}

/**
 * Load and check the manifest. `pin` = the build's VITE_PRIVACY_KEYS_SHA256. Throws KeysError (the caller shows the
 * reason and keeps private actions off).
 */
/** `production` is accepted for callers' convenience; PLONK keys have no preview / dry-run variant to refuse. */
/**
 * `manifest`: the manifest's file name next to the key files: `manifest.json` (default, Robinhood Chain) or
 * `manifest.<chainId>.json` for another chain. The circuits and files are the same on every chain; each manifest is
 * bound to one chain id and pinned on its own.
 */
export async function loadProvingKeys(o: { chainId: number; pin: string; base: string; manifest?: string; production?: boolean; fetchFn?: typeof fetch }): Promise<ProvingKeys> {
  const pin = o.pin.trim().toLowerCase();
  const base = o.base;
  const name = o.manifest ?? 'manifest.json';
  if (!/^manifest(\.\d{1,10})?\.json$/.test(name)) throw new KeysError('bad_manifest', 'The proving-key list has an unexpected name.');
  if (!pin) throw new KeysError('no_pin', 'The proving keys are not published in this version of the app yet.');
  if (!/^[0-9a-f]{64}$/.test(pin)) throw new KeysError('bad_pin', 'This version of the app has a malformed proving-key fingerprint.');
  const bytes = await fetchPinned(`${base}${name}`, pin, 64 * 1024, o.fetchFn);
  let manifest: KeysManifest;
  try {
    manifest = KeysManifestSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw new KeysError('bad_manifest', 'The proving-key list is malformed.');
  }
  if (manifest.chainId !== o.chainId) throw new KeysError('wrong_chain', `The proving keys are for chain ${manifest.chainId}, not ${o.chainId}.`);
  return { base, manifest, manifestSha256: pin };
}

/** URLs and fingerprints of one circuit's files (what the prover worker downloads and checks). */
export function circuitFiles(k: ProvingKeys, id: CircuitId): { wasm: { url: string; sha256: string }; zkey: { url: string; sha256: string }; vkey: { url: string; sha256: string } } {
  const c = k.manifest.circuits[id];
  const f = (e: KeyFile) => ({ url: `${k.base}${e.file}`, sha256: e.sha256 });
  return { wasm: f(c.wasm), zkey: f(c.zkey), vkey: f(c.vkey) };
}
