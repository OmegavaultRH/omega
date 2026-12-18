/**
 * Recovery key kit and backup verification — docs/key-lifecycle.md §8.
 *
 * - The recovery key is generated in its own CSPRNG draw (never derived from a device key or a mnemonic).
 * - Backup = OMGK container with role 2 and recovery KDF parameters (Argon2id 256 MiB, t=4), plus a
 *   passphrase (≥ 16 chars) written down separately.
 * - Verify without exposing: decrypt in memory → derive pk → compare keccak256(pk) with the on-chain
 *   `recoveryKeyHash()` → zero memory. No signature is produced and nothing is sent anywhere.
 */
import { hexToBytes } from '@noble/hashes/utils.js';
import { kdfMeetsPolicy, keyHashOfSeed, openContainer, parseContainerHeader, ROLE_RECOVERY, sealContainer, type KdfParams } from './container.ts';
import { constantTimeEqual, randomBytes, wipe } from './random.ts';

export const RECOVERY_LOSS_WARNING = 'If you lose every device and this kit, nobody, including OMEGA, can recover the vault.';

export interface RecoveryKit {
  /** OMGK v1 bytes, role 2. Store as a file and/or printed QR; never next to device keys. */
  container: Uint8Array;
  /** keccak256(recovery public key): register on chain as recoveryKeyHash. */
  recoveryKeyHash: `0x${string}`;
  warning: string;
}

export function createRecoveryKit(input: { passphrase: string; chainId: number | bigint; vault?: `0x${string}`; kdf?: KdfParams; allowWeakKdf?: boolean }): RecoveryKit {
  const seed = randomBytes(32);
  try {
    const container = sealContainer({ seed, passphrase: input.passphrase, role: ROLE_RECOVERY, chainId: input.chainId, ...(input.vault ? { vault: input.vault } : {}), ...(input.kdf ? { kdf: input.kdf } : {}), ...(input.allowWeakKdf ? { allowWeakKdf: true } : {}) });
    return { container, recoveryKeyHash: keyHashOfSeed(seed), warning: RECOVERY_LOSS_WARNING };
  } finally {
    wipe(seed);
  }
}

export type BackupCheck =
  /** `belowPolicy`: the kit opens and matches, but its KDF settings are below today's minimum; re-encrypt it (upgradeContainer). */
  | { ok: true; belowPolicy?: true }
  | { ok: false; reason: 'wrong_passphrase_or_corrupted' | 'not_a_recovery_kit' | 'different_key' | 'malformed' };

/**
 * Verifies that a recovery kit + passphrase restore the key registered on chain (`recoveryKeyHash()` read by the
 * caller). Returns a result; never throws on user error. The seed is wiped before returning.
 */
export function verifyRecoveryKit(container: Uint8Array, passphrase: string, onChainRecoveryKeyHash: `0x${string}`): BackupCheck {
  let header;
  try {
    header = parseContainerHeader(container);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (header.role !== ROLE_RECOVERY) return { ok: false, reason: 'not_a_recovery_kit' };
  let seed: Uint8Array | undefined;
  try {
    // Verification only compares the public key hash and never uses the key, so an old below-policy kit may be opened
    // here; the result says so, and the caller offers re-encryption. Everything that signs refuses such a container.
    seed = openContainer(container, passphrase, { allowBelowPolicy: true }).seed;
  } catch {
    return { ok: false, reason: 'wrong_passphrase_or_corrupted' };
  }
  try {
    const kh = keyHashOfSeed(seed);
    return constantTimeEqual(hexToBytes(kh.slice(2)), hexToBytes(onChainRecoveryKeyHash.toLowerCase().slice(2))) ? (kdfMeetsPolicy(header.role, header.kdf) ? { ok: true } : { ok: true, belowPolicy: true }) : { ok: false, reason: 'different_key' };
  } finally {
    wipe(seed);
  }
}
