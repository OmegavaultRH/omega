/**
 * Local vault key setup (docs/key-lifecycle.md §2, §3, §8). Everything runs on the device; nothing is sent.
 * Vaults are live on Robinhood Chain (OmegaVaultFactory in the deployments file) and are created on the
 * Omega website. Creating one from the phone is not built yet ("Launching soon" here): we build and show the creation
 * arguments but never submit them.
 */
import {
  createRecoveryKit,
  deviceKeyHash,
  DEVICE_KDF_OWASP_FLOOR,
  mldsaKeygen,
  mldsaSign,
  mldsaVerify,
  OMEGA_VAULT_CONTEXT,
  passphraseMeetsPolicy,
  randomBytes,
  sealContainer,
  verifyRecoveryKit,
  wipe,
  ROLE_DEVICE,
  ROLE_RECOVERY,
  MIN_RECOVERY_DELAY,
  MAX_RECOVERY_DELAY,
  type KdfParams,
  type BackupCheck,
} from '@omega/crypto';

/**
 * Mobile device-key KDF. The spec default (Argon2id 64 MiB, t=3) takes ~13 s in a JIT-less JS engine, which is the
 * closest local proxy for Hermes; the spec explicitly allows this OWASP floor on mobile and it is recorded in the
 * container header so unlock uses the same parameters.
 */
export const MOBILE_DEVICE_KDF: KdfParams = DEVICE_KDF_OWASP_FLOOR;

export interface DeviceKeyResult {
  container: Uint8Array;
  keyHash: `0x${string}`;
  publicKey: Uint8Array;
  selfTest: true;
}

export function createDeviceKey(input: { passphrase: string; chainId: number; kdf?: KdfParams; allowWeakKdf?: boolean }): DeviceKeyResult {
  if (!input.allowWeakKdf && !passphraseMeetsPolicy(ROLE_DEVICE, input.passphrase)) throw new Error('Device passphrase must be at least 10 characters.');
  const seed = randomBytes(32);
  const kp = mldsaKeygen(seed);
  try {
    // §2.5 self-test: sign a random 32-byte value, verify, discard.
    const probe = randomBytes(32);
    const sig = mldsaSign(kp.secretKey, probe, { context: OMEGA_VAULT_CONTEXT });
    if (!mldsaVerify(kp.publicKey, probe, sig, OMEGA_VAULT_CONTEXT)) throw new Error('key self-test failed');
    const container = sealContainer({ seed, passphrase: input.passphrase, role: ROLE_DEVICE, chainId: input.chainId, kdf: input.kdf ?? MOBILE_DEVICE_KDF, ...(input.allowWeakKdf ? { allowWeakKdf: true } : {}) });
    return { container, keyHash: deviceKeyHash(kp.publicKey), publicKey: kp.publicKey, selfTest: true };
  } finally {
    wipe(seed, kp.secretKey);
  }
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Generated recovery passphrase: 25 Crockford base32 characters (125 bits) in groups of five. Shown once. */
export function generateRecoveryPassphrase(): string {
  const bytes = randomBytes(25);
  const chars = Array.from(bytes, (b) => CROCKFORD[b & 31]!);
  wipe(bytes);
  return [0, 5, 10, 15, 20].map((i) => chars.slice(i, i + 5).join('')).join('-');
}

export function createRecovery(input: { passphrase: string; chainId: number; kdf?: KdfParams; allowWeakKdf?: boolean }) {
  if (!input.allowWeakKdf && !passphraseMeetsPolicy(ROLE_RECOVERY, input.passphrase)) throw new Error('Recovery passphrase must be at least 16 characters.');
  return createRecoveryKit({ passphrase: input.passphrase, chainId: input.chainId, ...(input.kdf ? { kdf: input.kdf } : {}), ...(input.allowWeakKdf ? { allowWeakKdf: true } : {}) });
}

/**
 * Backup verification without revealing the secret: decrypt in memory, derive the key hash, compare, wipe.
 * Before a vault exists the reference is the recovery key hash recorded on this device at creation; after
 * deployment it must be the on-chain `recoveryKeyHash()`.
 */
export function verifyBackup(container: Uint8Array, passphrase: string, referenceKeyHash: `0x${string}`): BackupCheck {
  return verifyRecoveryKit(container, passphrase, referenceKeyHash);
}

export const BACKUP_CHECK_TEXT: Record<Exclude<BackupCheck, { ok: true }>['reason'], string> = {
  wrong_passphrase_or_corrupted: 'Wrong passphrase, or the kit is damaged.',
  not_a_recovery_kit: 'This file is a phone key, not a recovery kit.',
  different_key: 'This kit opens, but it\'s for a different vault.',
  malformed: 'This is not an OMEGA recovery kit.',
};

export interface VaultCreationReview {
  status: 'Launching soon';
  chainId: number;
  deviceKeyHash: `0x${string}`;
  recoveryKeyHash: `0x${string}`;
  recoveryDelaySeconds: bigint;
  userSalt: `0x${string}`;
  blockers: string[];
  notes: string[];
}

export function buildVaultCreationReview(input: { chainId: number; deviceKeyHash: `0x${string}`; recoveryKeyHash: `0x${string}`; recoveryDelaySeconds: bigint }): VaultCreationReview {
  if (input.recoveryDelaySeconds < MIN_RECOVERY_DELAY || input.recoveryDelaySeconds > MAX_RECOVERY_DELAY) throw new Error('Recovery delay can be at most 90 days.');
  if (input.deviceKeyHash.toLowerCase() === input.recoveryKeyHash.toLowerCase()) throw new Error('Device and recovery keys must differ.');
  const salt = randomBytes(32);
  return {
    status: 'Launching soon',
    chainId: input.chainId,
    deviceKeyHash: input.deviceKeyHash,
    recoveryKeyHash: input.recoveryKeyHash,
    recoveryDelaySeconds: input.recoveryDelaySeconds,
    userSalt: `0x${Array.from(salt, (b) => b.toString(16).padStart(2, '0')).join('')}`,
    blockers: ['Creating a vault from this phone is coming soon. Vaults are live on the Omega website (app.omegavault.tech), where you create one and sign in your own wallet.'],
    notes: ['Nothing has been sent.', 'Your keys stay on this phone. OMEGA can\'t get them back for you.'],
  };
}
