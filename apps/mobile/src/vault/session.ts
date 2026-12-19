/**
 * Unlock + local signing. The passphrase is used once to derive the KEK, the seed is decrypted, the key hash is
 * checked, and every buffer is wiped before returning. Signing re-derives the key for one signature only.
 */
import { openContainer, mldsaKeygen, signVaultDigest, verifyVaultDigest, wipe, ROLE_DEVICE } from '@omega/crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import { loadDeviceContainer } from '../platform/secureKeys';
import { getState, session, setState } from '../state/store';
import { forgetVaultWords } from './words';

const yieldFrame = () => new Promise((r) => setTimeout(r, 30));

export async function unlockWithPassphrase(passphrase: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const s = getState();
  if (!s.vault) return { ok: false, message: 'No device key on this device.' };
  await yieldFrame();
  let container: Uint8Array | null = null;
  try {
    container = await loadDeviceContainer({ requireBiometrics: s.prefs.biometrics });
  } catch {
    return { ok: false, message: 'Biometric check was cancelled or failed.' };
  }
  if (!container) return { ok: false, message: 'The encrypted key could not be read from secure storage.' };
  try {
    const { seed } = openContainer(container, passphrase, { role: ROLE_DEVICE, keyHash: s.vault.deviceKeyHash as `0x${string}` });
    wipe(seed);
    session.unlock(Date.now());
    setState({ locked: false }, false);
    return { ok: true };
  } catch {
    return { ok: false, message: 'Wrong passphrase.' };
  } finally {
    wipe(container);
  }
}

export function lockNow() {
  forgetVaultWords();
  session.lock('manual');
  setState({ locked: true, lockReason: 'manual' }, false);
}

/** Signs a 32-byte digest with the device key (ML-DSA-65, ctx OMEGA/PQVAULT/v1) and verifies it locally. Never submits. */
export async function signDigestLocally(digestHex: `0x${string}`, passphrase: string): Promise<{ signature: Uint8Array; publicKey: Uint8Array }> {
  const s = getState();
  if (!s.vault) throw new Error('No device key');
  if (!session.check(Date.now())) throw new Error('Session locked');
  const container = await loadDeviceContainer({ requireBiometrics: s.prefs.biometrics });
  if (!container) throw new Error('Key not readable');
  let seed: Uint8Array | undefined;
  let sk: Uint8Array | undefined;
  try {
    seed = openContainer(container, passphrase, { role: ROLE_DEVICE, keyHash: s.vault.deviceKeyHash as `0x${string}` }).seed;
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const digest = hexToBytes(digestHex.slice(2));
    const signature = signVaultDigest(sk, digest);
    if (!verifyVaultDigest(kp.publicKey, digest, signature)) throw new Error('local verification failed');
    return { signature, publicKey: kp.publicKey };
  } finally {
    wipe(seed, sk, container);
  }
}
