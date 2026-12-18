/**
 * ML-DSA-65 (FIPS 204) via @noble/post-quantum. Pure (non-prehash) interface with a context string.
 * noble/post-quantum is maintained and tested against NIST vectors, but is NOT claimed to be independently
 * audited for its post-quantum code (see DECISIONS.md D-005).
 *
 * Vault authorizations sign the 32-byte EIP-712 digest with ctx = "OMEGA/PQVAULT/v1" (ADR-001 §4).
 * `verify` never throws on malformed input; it returns false.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { randomBytes, wipe } from './random.ts';

export const MLDSA65 = {
  name: 'ML-DSA-65',
  publicKeyBytes: 1952,
  secretKeyBytes: 4032,
  signatureBytes: 3309,
  seedBytes: 32,
} as const;

const enc = new TextEncoder();
export const OMEGA_VAULT_CONTEXT = enc.encode('OMEGA/PQVAULT/v1');
export const OMEGA_PAIRING_CONTEXT = enc.encode('OMEGA/PAIR/v1');
export const OMEGA_BACKUP_CONTEXT = enc.encode('OMEGA/BACKUP/v1');

export interface MlDsaKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Key generation. With a seed it is deterministic (FIPS 204 ML-DSA.KeyGen_internal(ξ)). */
export function mldsaKeygen(seed?: Uint8Array): MlDsaKeyPair {
  if (seed !== undefined && seed.length !== MLDSA65.seedBytes) throw new RangeError(`seed must be ${MLDSA65.seedBytes} bytes`);
  const s = seed ?? randomBytes(MLDSA65.seedBytes);
  try {
    const { publicKey, secretKey } = ml_dsa65.keygen(s);
    return { publicKey, secretKey };
  } finally {
    if (!seed) wipe(s);
  }
}

export interface SignOptions {
  context?: Uint8Array;
  /** Deterministic signing (FIPS 204 "deterministic variant"). Default: hedged (fresh randomness). */
  deterministic?: boolean;
}

export function mldsaSign(secretKey: Uint8Array, message: Uint8Array, opts: SignOptions = {}): Uint8Array {
  if (secretKey.length !== MLDSA65.secretKeyBytes) throw new RangeError('invalid ML-DSA-65 secret key length');
  const context = opts.context ?? new Uint8Array(0);
  if (context.length > 255) throw new RangeError('context longer than 255 bytes');
  return ml_dsa65.sign(message, secretKey, { context, extraEntropy: opts.deterministic ? false : randomBytes(32) });
}

export function mldsaVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, context: Uint8Array = new Uint8Array(0)): boolean {
  if (publicKey.length !== MLDSA65.publicKeyBytes || signature.length !== MLDSA65.signatureBytes || context.length > 255) return false;
  try {
    return ml_dsa65.verify(signature, message, publicKey, { context });
  } catch {
    return false;
  }
}

/**
 * Mirror of contracts/src/vault/OmegaPQKeyCheck.sol (red-team VR-03). Counts the t1 coefficients (pk[32..1952],
 * 1,536 ten-bit values, little-endian bit packing) in [64, 959]. A key whose t1 is dominated by small values
 * (t1 = 0, t1 = 1023 ≡ -1, ...) is a key ANYONE can sign for; the factory and the vault refuse it when it is added.
 * Honest keys have ~1,344 large coefficients; the threshold is 768.
 */
export const MLDSA65_MIN_LARGE_T1 = 768;
export function mldsa65LargeT1Count(publicKey: Uint8Array): number {
  if (publicKey.length !== MLDSA65.publicKeyBytes) throw new RangeError('invalid ML-DSA-65 public key length');
  let large = 0;
  for (let i = 0; i < 1536; i++) {
    const bit = i * 10;
    const o = 32 + (bit >> 3);
    const c = ((publicKey[o]! | (publicKey[o + 1]! << 8)) >> (bit & 7)) & 0x3ff;
    if (c >= 64 && c <= 959) large++;
  }
  return large;
}

/** True iff the vault contracts would accept `publicKey` as a NEW device or recovery key (length + VR-03 rule). */
export function isAcceptableMldsa65PublicKey(publicKey: Uint8Array): boolean {
  return publicKey.length === MLDSA65.publicKeyBytes && mldsa65LargeT1Count(publicKey) >= MLDSA65_MIN_LARGE_T1;
}

/** Device key id / on-chain `deviceKeyHash` = keccak256(publicKey). */
export function deviceKeyHash(publicKey: Uint8Array): `0x${string}` {
  if (publicKey.length !== MLDSA65.publicKeyBytes) throw new RangeError('invalid ML-DSA-65 public key length');
  return `0x${bytesToHex(keccak_256(publicKey))}`;
}

export function publicKeyFromSecret(secretKey: Uint8Array): Uint8Array {
  return ml_dsa65.getPublicKey(secretKey);
}

/** Vault authorization: sign a 32-byte digest under the vault context. */
export function signVaultDigest(secretKey: Uint8Array, digest: Uint8Array, opts: { deterministic?: boolean } = {}): Uint8Array {
  if (digest.length !== 32) throw new RangeError('vault digest must be 32 bytes');
  return mldsaSign(secretKey, digest, { context: OMEGA_VAULT_CONTEXT, deterministic: opts.deterministic ?? false });
}

export function verifyVaultDigest(publicKey: Uint8Array, digest: Uint8Array, signature: Uint8Array): boolean {
  if (digest.length !== 32) return false;
  return mldsaVerify(publicKey, digest, signature, OMEGA_VAULT_CONTEXT);
}
