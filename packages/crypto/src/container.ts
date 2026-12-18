/**
 * Encrypted key container `OMGK` v1 — byte-exact implementation of docs/key-lifecycle.md §3.
 *
 * | Off | Size | Field      | Value |
 * |   0 |  4 | magic      | "OMGK" |
 * |   4 |  1 | version    | 0x01 |
 * |   5 |  1 | role       | 0x01 device, 0x02 recovery |
 * |   6 |  1 | paramSet   | 0x41 (ML-DSA-65) |
 * |   7 |  1 | kdfId      | 0x01 Argon2id, 0x02 scrypt |
 * |   8 |  4 | kdfA       | Argon2id m (KiB) | scrypt log2 N |
 * |  12 |  4 | kdfB       | Argon2id t       | scrypt r |
 * |  16 |  1 | kdfC       | p |
 * |  17 | 16 | salt       | CSPRNG |
 * |  33 | 24 | nonce      | CSPRNG |
 * |  57 |  8 | chainId    | |
 * |  65 | 20 | vault      | zero before the vault exists; re-wrap after creation |
 * |  85 | 32 | keyHash    | keccak256(publicKey) |
 * | 117 | 48 | ct‖tag     | XChaCha20-Poly1305(kek, nonce, aad = bytes[0..117)).encrypt(seed32) |
 * Total 165 bytes (docs/key-lifecycle.md §3).
 *
 * kek = KDF(utf8(passphrase.normalize('NFKC')), salt) with parameters recorded in the header.
 * Only the 32-byte seed is stored; the secret key is re-derived on unlock and the public key hash is checked.
 */
import { scrypt } from '@noble/hashes/scrypt.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { constantTimeEqual, randomBytes, wipe } from './random.ts';
import { COMMON_PASSWORDS_TEXT } from './commonPasswords.ts';

export const OMGK_MAGIC = new Uint8Array([0x4f, 0x4d, 0x47, 0x4b]);
export const OMGK_VERSION = 0x01;
export const PARAMSET_MLDSA65 = 0x41;
export const OMGK_HEADER_LEN = 117;
export const OMGK_TOTAL_LEN = 165;

export const ROLE_DEVICE = 1;
export const ROLE_RECOVERY = 2;
export type KeyRole = typeof ROLE_DEVICE | typeof ROLE_RECOVERY;

export type KdfParams = { kind: 'argon2id'; mKiB: number; t: number; p: number } | { kind: 'scrypt'; log2N: number; r: number; p: number };

/** Defaults (§3). Device: Argon2id 64 MiB, t=3. Recovery: Argon2id 256 MiB, t=4. */
export const DEVICE_KDF_DEFAULT: KdfParams = { kind: 'argon2id', mKiB: 65_536, t: 3, p: 1 };
export const DEVICE_KDF_MOBILE_SCRYPT: KdfParams = { kind: 'scrypt', log2N: 17, r: 8, p: 1 };
export const DEVICE_KDF_OWASP_FLOOR: KdfParams = { kind: 'argon2id', mKiB: 19_456, t: 2, p: 1 };
export const RECOVERY_KDF_DEFAULT: KdfParams = { kind: 'argon2id', mKiB: 262_144, t: 4, p: 1 };

export class ContainerError extends Error {
  readonly code: 'format' | 'version' | 'param_set' | 'binding_mismatch' | 'decrypt_failed' | 'weak_params' | 'key_hash_mismatch' | 'passphrase_policy';
  constructor(code: ContainerError['code'], message: string) {
    super(message);
    this.name = 'ContainerError';
    this.code = code;
  }
}

/** Policy minimums. Clients may go higher, never lower. */
export function kdfMeetsPolicy(role: KeyRole, k: KdfParams): boolean {
  if (role === ROLE_RECOVERY) return k.kind === 'argon2id' && k.mKiB >= 262_144 && k.t >= 4 && k.p >= 1;
  if (k.kind === 'argon2id') return k.mKiB >= 19_456 && k.t >= 2 && k.p >= 1;
  return k.log2N >= 17 && k.r >= 8 && k.p >= 1;
}

export function passphraseMeetsPolicy(role: KeyRole, passphrase: string): boolean {
  return passphraseProblem(role, passphrase) === null;
}

let common: Set<string> | undefined;
const commonSet = () => (common ??= new Set(COMMON_PASSWORDS_TEXT.split('\n')));
/** Keyboard rows and columns, the alphabet and digits: runs of 3+ along these (either way) carry almost no guesswork. */
const WALKS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p', 'qazwsxedcrfvtgbyhnujmikolp', '!@#$%^&*()'];
const WALK_RUNS: string[] = (() => {
  const out = new Set<string>();
  for (const w of WALKS) {
    for (const x of [w, [...w].reverse().join('')]) {
      for (let n = x.length; n >= 3; n--) for (let i = 0; i + n <= x.length; i++) out.add(x.slice(i, i + n));
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
})();
const WEAK_WORDS = ['password', 'passw0rd', 'p@ssword', 'p@ssw0rd', 'omega', '0mega'];
const unleet = (s: string) => s.replace(/[0134578@$!|]/g, (c) => ({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i', '|': 'l' })[c] ?? c);

/**
 * Why a passphrase is refused, in one short sentence, or null when it is fine: too short (10 characters for a device
 * key, 16 for recovery), on the common-password list (also with digits or symbols around it, or in leetspeak), one
 * repeated character or pattern, a run along the alphabet or the keyboard, or "password" / "omega" with little else.
 */
export function passphraseProblem(role: KeyRole, passphrase: string): string | null {
  const p = passphrase.normalize('NFKC');
  const min = role === ROLE_RECOVERY ? 16 : 10;
  if ([...p].length < min) return `Use at least ${min} characters.`;
  const lc = p.toLowerCase();
  const list = commonSet();
  const base = lc.replace(/^[^a-z]+|[^a-z]+$/g, '');
  if (list.has(lc) || list.has(lc.replace(/\s+/g, '')) || (base.length >= 3 && (list.has(base) || list.has(unleet(base)))) || list.has(unleet(lc))) return 'This password is too common. Pick another.';
  // The same shorter password typed twice or more.
  const twice = lc.match(/^(.+?)\1+$/);
  if (twice && [...twice[1]!].length < min) return 'This password is too easy to guess. Pick another.';
  // What is left after the parts anyone tries first.
  let rest = lc.replace(/\s+/g, '');
  for (const w of WEAK_WORDS) rest = rest.split(w).join('');
  for (const r of WALK_RUNS) if (rest.includes(r)) rest = rest.split(r).join('');
  rest = rest.replace(/(.)\1+/g, '$1');
  const unit = rest.match(/^(.{1,4}?)\1+$/);
  if (unit) rest = unit[1]!;
  if (rest.length < 5 || new Set(rest).size < 4) return 'This password is too easy to guess. Pick another.';
  return null;
}

/**
 * Upper bounds for KDF parameters read from a header. The header is attacker-controlled until the AEAD tag is checked,
 * and the KDF runs first, so unbounded values (t = 2^32-1, m = 4 GiB, scrypt p = 255) hang or crash the worker on
 * a tampered container or a malicious "recovery kit" file (red team RT-K1). Bounds sit well above every value we write
 * (device 64 MiB t=3, recovery 256 MiB t=4, scrypt logN 17 r=8 p=1).
 */
export const KDF_MAX = { argon2MiB: 1024, argon2T: 16, argon2P: 8, scryptLog2N: 20, scryptR: 16, scryptP: 4 } as const;

export function kdfWithinBounds(k: KdfParams): boolean {
  if (k.kind === 'argon2id') return k.mKiB >= 8 * k.p && k.mKiB <= KDF_MAX.argon2MiB * 1024 && k.t >= 1 && k.t <= KDF_MAX.argon2T && k.p >= 1 && k.p <= KDF_MAX.argon2P;
  return k.log2N >= 1 && k.log2N <= KDF_MAX.scryptLog2N && k.r >= 1 && k.r <= KDF_MAX.scryptR && k.p >= 1 && k.p <= KDF_MAX.scryptP;
}

export function deriveKek(passphrase: string, salt: Uint8Array, k: KdfParams): Uint8Array {
  if (!kdfWithinBounds(k)) throw new ContainerError('format', `bad ${k.kind} params: out of range`);
  const pw = new TextEncoder().encode(passphrase.normalize('NFKC'));
  try {
    if (k.kind === 'argon2id') {
      return argon2id(pw, salt, { m: k.mKiB, t: k.t, p: k.p, dkLen: 32 });
    }
    return scrypt(pw, salt, { N: 2 ** k.log2N, r: k.r, p: k.p, dkLen: 32, maxmem: 2 ** 31 });
  } finally {
    wipe(pw);
  }
}

const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const readU32 = (b: Uint8Array, o: number) => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;

export interface ContainerHeader {
  version: number;
  role: KeyRole;
  paramSet: number;
  kdf: KdfParams;
  salt: Uint8Array;
  nonce: Uint8Array;
  chainId: bigint;
  vault: `0x${string}`;
  keyHash: `0x${string}`;
}

function encodeHeader(h: ContainerHeader): Uint8Array {
  const out = new Uint8Array(OMGK_HEADER_LEN);
  out.set(OMGK_MAGIC, 0);
  out[4] = h.version;
  out[5] = h.role;
  out[6] = h.paramSet;
  if (h.kdf.kind === 'argon2id') {
    out[7] = 0x01;
    out.set(u32be(h.kdf.mKiB), 8);
    out.set(u32be(h.kdf.t), 12);
  } else {
    out[7] = 0x02;
    out.set(u32be(h.kdf.log2N), 8);
    out.set(u32be(h.kdf.r), 12);
  }
  out[16] = h.kdf.p;
  out.set(h.salt, 17);
  out.set(h.nonce, 33);
  for (let i = 0; i < 8; i++) out[57 + i] = Number((h.chainId >> BigInt(8 * (7 - i))) & 0xffn);
  out.set(hexToBytes(h.vault.slice(2)), 65);
  out.set(hexToBytes(h.keyHash.slice(2)), 85);
  return out;
}

export function parseContainerHeader(bytes: Uint8Array): ContainerHeader {
  if (bytes.length !== OMGK_TOTAL_LEN) throw new ContainerError('format', `container must be ${OMGK_TOTAL_LEN} bytes`);
  for (let i = 0; i < 4; i++) if (bytes[i] !== OMGK_MAGIC[i]) throw new ContainerError('format', 'bad magic');
  if (bytes[4] !== OMGK_VERSION) throw new ContainerError('version', `unsupported OMGK version ${bytes[4]}`);
  const role = bytes[5];
  if (role !== ROLE_DEVICE && role !== ROLE_RECOVERY) throw new ContainerError('format', 'unknown role');
  if (bytes[6] !== PARAMSET_MLDSA65) throw new ContainerError('param_set', 'unknown parameter set');
  const kdfId = bytes[7];
  let kdf: KdfParams;
  if (kdfId === 0x01) kdf = { kind: 'argon2id', mKiB: readU32(bytes, 8), t: readU32(bytes, 12), p: bytes[16]! };
  else if (kdfId === 0x02) kdf = { kind: 'scrypt', log2N: readU32(bytes, 8), r: readU32(bytes, 12), p: bytes[16]! };
  else throw new ContainerError('format', 'unknown kdf');
  let chainId = 0n;
  for (let i = 0; i < 8; i++) chainId = (chainId << 8n) | BigInt(bytes[57 + i]!);
  return {
    version: OMGK_VERSION,
    role,
    paramSet: PARAMSET_MLDSA65,
    kdf,
    salt: bytes.slice(17, 33),
    nonce: bytes.slice(33, 57),
    chainId,
    vault: `0x${bytesToHex(bytes.subarray(65, 85))}`,
    keyHash: `0x${bytesToHex(bytes.subarray(85, 117))}`,
  };
}

export interface SealInput {
  seed: Uint8Array;
  passphrase: string;
  role: KeyRole;
  chainId: number | bigint;
  /** Zero address before the vault exists. */
  vault?: `0x${string}`;
  kdf?: KdfParams;
  /** Tests only. */
  allowWeakKdf?: boolean;
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

export function keyHashOfSeed(seed: Uint8Array): `0x${string}` {
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  wipe(secretKey);
  return `0x${bytesToHex(keccak_256(publicKey))}`;
}

export function sealContainer(input: SealInput): Uint8Array {
  if (input.seed.length !== 32) throw new ContainerError('format', 'seed must be 32 bytes');
  const kdf = input.kdf ?? (input.role === ROLE_RECOVERY ? RECOVERY_KDF_DEFAULT : DEVICE_KDF_DEFAULT);
  if (!input.allowWeakKdf) {
    if (!kdfMeetsPolicy(input.role, kdf)) throw new ContainerError('weak_params', 'KDF parameters are below the minimum for this role');
    if (!passphraseMeetsPolicy(input.role, input.passphrase)) throw new ContainerError('passphrase_policy', 'passphrase too short for this role');
  }
  if (input.passphrase.length === 0) throw new ContainerError('passphrase_policy', 'empty passphrase');
  const vault = (input.vault ?? ZERO_ADDRESS).toLowerCase() as `0x${string}`;
  if (!/^0x[0-9a-f]{40}$/.test(vault)) throw new ContainerError('format', 'bad vault address');
  const header = encodeHeader({
    version: OMGK_VERSION,
    role: input.role,
    paramSet: PARAMSET_MLDSA65,
    kdf,
    salt: randomBytes(16),
    nonce: randomBytes(24),
    chainId: BigInt(input.chainId),
    vault,
    keyHash: keyHashOfSeed(input.seed),
  });
  const salt = header.slice(17, 33);
  const nonce = header.slice(33, 57);
  const kek = deriveKek(input.passphrase, salt, kdf);
  try {
    const ct = xchacha20poly1305(kek, nonce, header).encrypt(input.seed);
    const out = new Uint8Array(OMGK_TOTAL_LEN);
    out.set(header);
    out.set(ct, OMGK_HEADER_LEN);
    return out;
  } finally {
    wipe(kek);
  }
}

export interface OpenExpect {
  role?: KeyRole;
  chainId?: number | bigint;
  /** Expected vault; pass the zero address for pre-creation containers. */
  vault?: `0x${string}`;
  keyHash?: `0x${string}`;
  /**
   * Open a container whose KDF parameters are below the current policy. Only for re-encryption (`upgradeContainer`,
   * `rewrapContainer` to policy-compliant parameters) and tests; anything that USES the key must not set it.
   */
  allowBelowPolicy?: boolean;
}

export const WEAK_KDF_MESSAGE = 'KDF parameters are below the minimum for this role. Re-encrypt the key with current settings (upgradeContainer) before using it.';

/** Decrypts and returns the 32-byte seed after verifying header binding and keccak256(pk) == keyHash. */
export function openContainer(bytes: Uint8Array, passphrase: string, expect: OpenExpect = {}): { seed: Uint8Array; header: ContainerHeader } {
  const h = parseContainerHeader(bytes);
  if (expect.role !== undefined && h.role !== expect.role) throw new ContainerError('binding_mismatch', 'container has a different role');
  if (expect.chainId !== undefined && h.chainId !== BigInt(expect.chainId)) throw new ContainerError('binding_mismatch', 'container is for a different chain');
  if (expect.vault !== undefined && h.vault !== expect.vault.toLowerCase()) throw new ContainerError('binding_mismatch', 'container is for a different vault');
  if (expect.keyHash !== undefined && h.keyHash !== expect.keyHash.toLowerCase()) throw new ContainerError('binding_mismatch', 'container holds a different key');
  // key-lifecycle §9: KDF params below minimum → refuse. Checked before the KDF runs, so a weak container costs nothing.
  if (!expect.allowBelowPolicy && !kdfMeetsPolicy(h.role, h.kdf)) throw new ContainerError('weak_params', WEAK_KDF_MESSAGE);
  const kek = deriveKek(passphrase, h.salt, h.kdf);
  let seed: Uint8Array;
  try {
    seed = xchacha20poly1305(kek, h.nonce, bytes.subarray(0, OMGK_HEADER_LEN)).decrypt(bytes.subarray(OMGK_HEADER_LEN));
  } catch {
    throw new ContainerError('decrypt_failed', 'wrong passphrase or corrupted container');
  } finally {
    wipe(kek);
  }
  const kh = keyHashOfSeed(seed);
  if (!constantTimeEqual(hexToBytes(kh.slice(2)), hexToBytes(h.keyHash.slice(2)))) {
    wipe(seed);
    throw new ContainerError('key_hash_mismatch', 'decrypted key does not match the header keyHash');
  }
  return { seed, header: h };
}

export function needsMigration(bytes: Uint8Array): { needed: boolean; reasons: string[] } {
  const h = parseContainerHeader(bytes);
  const reasons: string[] = [];
  if (!kdfMeetsPolicy(h.role, h.kdf)) reasons.push('KDF parameters below current policy');
  if (h.vault === ZERO_ADDRESS) reasons.push('not yet bound to a vault address');
  return { needed: reasons.length > 0, reasons };
}

/**
 * Re-wrap: bind to the created vault address and/or raise KDF parameters. Never weakens: target parameters
 * must meet policy (unless tests opt out). The caller stores the new blob before deleting the old one.
 */
export function rewrapContainer(bytes: Uint8Array, passphrase: string, change: { vault?: `0x${string}`; kdf?: KdfParams; newPassphrase?: string; allowWeakKdf?: boolean }): Uint8Array {
  const parsed = parseContainerHeader(bytes);
  const target = change.kdf ?? parsed.kdf;
  // A below-policy container may be opened here only when the result meets policy: this is the re-encrypt path.
  const { seed, header } = openContainer(bytes, passphrase, { allowBelowPolicy: !!change.allowWeakKdf || kdfMeetsPolicy(parsed.role, target) });
  try {
    if (header.vault !== ZERO_ADDRESS && change.vault && change.vault.toLowerCase() !== header.vault) {
      throw new ContainerError('binding_mismatch', 'container is already bound to another vault');
    }
    return sealContainer({
      seed,
      passphrase: change.newPassphrase ?? passphrase,
      role: header.role,
      chainId: header.chainId,
      vault: change.vault ?? header.vault,
      kdf: change.kdf ?? header.kdf,
      ...(change.allowWeakKdf ? { allowWeakKdf: true } : {}),
    });
  } finally {
    wipe(seed);
  }
}

/** Default parameters for a role, used when re-encrypting a container that is below policy. */
export function defaultKdfFor(role: KeyRole): KdfParams {
  return role === ROLE_RECOVERY ? RECOVERY_KDF_DEFAULT : DEVICE_KDF_DEFAULT;
}

/**
 * The re-encrypt path for containers refused by `openContainer` with `weak_params`: opens with the old parameters and
 * seals the same seed, role, chain and vault binding under `kdf` (default: the role's current default). The target must
 * meet policy, so this can never produce a weak container. Store the result before deleting the old blob.
 */
export function upgradeContainer(bytes: Uint8Array, passphrase: string, opts: { kdf?: KdfParams } = {}): { container: Uint8Array; upgraded: boolean } {
  const h = parseContainerHeader(bytes);
  if (kdfMeetsPolicy(h.role, h.kdf) && !opts.kdf) return { container: bytes, upgraded: false };
  const kdf = opts.kdf ?? defaultKdfFor(h.role);
  if (!kdfMeetsPolicy(h.role, kdf)) throw new ContainerError('weak_params', 'target KDF parameters are below the minimum for this role');
  return { container: rewrapContainer(bytes, passphrase, { kdf }), upgraded: true };
}

// base64url helpers for storage/transport
export function toBase64Url(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new ContainerError('format', 'invalid base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
