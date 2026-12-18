/**
 * Passphrase-sealed JSON (`OMGS` v1) for local secrets that are not key seeds: privacy-pool note secrets, exit
 * secrets for action-created notes, receive-code secrets and the stealth viewing key. Same primitives and KDF bounds
 * as the OMGK key container (container.ts): Argon2id (or scrypt) → XChaCha20-Poly1305 with the header as AAD.
 *
 * | Off | Size | Field  |
 * |   0 |  4 | magic "OMGS" |
 * |   4 |  1 | version 0x01 |
 * |   5 |  1 | kdfId 0x01 Argon2id, 0x02 scrypt |
 * |   6 |  4 | kdfA (Argon2id m KiB | scrypt log2 N) |
 * |  10 |  4 | kdfB (Argon2id t | scrypt r) |
 * |  14 |  1 | kdfC p |
 * |  15 | 16 | salt |
 * |  31 | 24 | nonce |
 * |  55 |  … | ciphertext ‖ tag (UTF-8 JSON) |
 *
 * A `SealSession` keeps the derived key in memory while the user's notes are unlocked, so every save re-encrypts
 * with a fresh nonce without asking for the passphrase again. `closeSealSession` wipes it.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ContainerError, deriveKek, kdfWithinBounds, type KdfParams } from './container.ts';
import { randomBytes, wipe } from './random.ts';

export const OMGS_MAGIC = new Uint8Array([0x4f, 0x4d, 0x47, 0x53]);
export const OMGS_HEADER_LEN = 55;
/** Local secrets file default: the device-key KDF floor (19 MiB, t = 2), so unlocking stays under a second. */
export const SEALED_KDF_DEFAULT: KdfParams = { kind: 'argon2id', mKiB: 19_456, t: 2, p: 1 };
export const SEALED_MIN_PASSPHRASE = 10;
/** Upper bound on the plaintext (bounded state; 4 MiB). */
export const SEALED_MAX_BYTES = 4 * 1024 * 1024;

export interface SealSession {
  readonly kdf: KdfParams;
  readonly salt: Uint8Array;
  key: Uint8Array;
}

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const rd32 = (b: Uint8Array, o: number) => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;

function header(kdf: KdfParams, salt: Uint8Array, nonce: Uint8Array): Uint8Array {
  const h = new Uint8Array(OMGS_HEADER_LEN);
  h.set(OMGS_MAGIC, 0);
  h[4] = 1;
  if (kdf.kind === 'argon2id') {
    h[5] = 1;
    h.set(u32(kdf.mKiB), 6);
    h.set(u32(kdf.t), 10);
  } else {
    h[5] = 2;
    h.set(u32(kdf.log2N), 6);
    h.set(u32(kdf.r), 10);
  }
  h[14] = kdf.p;
  h.set(salt, 15);
  h.set(nonce, 31);
  return h;
}

function parse(bytes: Uint8Array): { kdf: KdfParams; salt: Uint8Array; nonce: Uint8Array; head: Uint8Array; ct: Uint8Array } {
  if (bytes.length < OMGS_HEADER_LEN + 16 || !OMGS_MAGIC.every((b, i) => bytes[i] === b)) throw new ContainerError('format', 'not an OMGS sealed file');
  if (bytes[4] !== 1) throw new ContainerError('version', 'unsupported OMGS version');
  const a = rd32(bytes, 6);
  const b = rd32(bytes, 10);
  const p = bytes[14] ?? 0;
  const kdf: KdfParams = bytes[5] === 1 ? { kind: 'argon2id', mKiB: a, t: b, p } : bytes[5] === 2 ? { kind: 'scrypt', log2N: a, r: b, p } : (() => { throw new ContainerError('format', 'unknown KDF'); })();
  if (!kdfWithinBounds(kdf)) throw new ContainerError('format', 'KDF parameters out of range');
  return { kdf, salt: bytes.slice(15, 31), nonce: bytes.slice(31, 55), head: bytes.slice(0, OMGS_HEADER_LEN), ct: bytes.slice(OMGS_HEADER_LEN) };
}

/** New session (new salt) for a new sealed file. Throws on a short passphrase. */
export function createSealSession(passphrase: string, kdf: KdfParams = SEALED_KDF_DEFAULT): SealSession {
  if ([...passphrase.normalize('NFKC')].length < SEALED_MIN_PASSPHRASE) throw new ContainerError('passphrase_policy', `passphrase must be at least ${SEALED_MIN_PASSPHRASE} characters`);
  const salt = randomBytes(16);
  return { kdf, salt, key: deriveKek(passphrase, salt, kdf) };
}

export function sealJson(session: SealSession, value: unknown): Uint8Array {
  const pt = new TextEncoder().encode(JSON.stringify(value));
  if (pt.length > SEALED_MAX_BYTES) throw new ContainerError('format', 'sealed content too large');
  const nonce = randomBytes(24);
  const head = header(session.kdf, session.salt, nonce);
  try {
    const ct = xchacha20poly1305(session.key, nonce, head).encrypt(pt);
    const out = new Uint8Array(head.length + ct.length);
    out.set(head);
    out.set(ct, head.length);
    return out;
  } finally {
    wipe(pt);
  }
}

/** Decrypt with the passphrase. Returns the value and a session for later saves. Wrong passphrase → decrypt_failed. */
export function openSealedJson(bytes: Uint8Array, passphrase: string): { value: unknown; session: SealSession } {
  const f = parse(bytes);
  const key = deriveKek(passphrase, f.salt, f.kdf);
  let pt: Uint8Array;
  try {
    pt = xchacha20poly1305(key, f.nonce, f.head).decrypt(f.ct);
  } catch {
    wipe(key);
    throw new ContainerError('decrypt_failed', 'wrong passphrase or damaged file');
  }
  try {
    return { value: JSON.parse(new TextDecoder().decode(pt)), session: { kdf: f.kdf, salt: f.salt, key } };
  } finally {
    wipe(pt);
  }
}

export function closeSealSession(s: SealSession | null | undefined): void {
  if (s) wipe(s.key);
}

export function isSealedFile(bytes: Uint8Array): boolean {
  return bytes.length > OMGS_HEADER_LEN && OMGS_MAGIC.every((b, i) => bytes[i] === b);
}
