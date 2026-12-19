/**
 * Key material storage.
 *
 * What is stored: the ENCRYPTED OMGK container (passphrase KDF + XChaCha20-Poly1305, @omega/crypto), additionally
 * wrapped with a random 32-byte wrapping key. Both live in expo-secure-store:
 *   - iOS: Keychain, kSecAttrAccessibleWhenUnlockedThisDeviceOnly (not synced to iCloud, not in backups).
 *   - Android: values encrypted with an AES key held in Android Keystore (hardware-backed where the device has a
 *     TEE/StrongBox); stored in app-private SharedPreferences; app.json sets allowBackup=false.
 * With "Require biometrics" on, the wrapping key is stored with requireAuthentication, so the OS asks for Face ID /
 * fingerprint before releasing it.
 *
 * Limits (stated in the UI): hardware-backed WRAPPING is not hardware PQ SIGNING.
 * The ML-DSA secret key is re-derived and used in JS memory for the duration of one signature, then zeroed (best
 * effort; the JS GC may keep copies). Secure Enclave / StrongBox cannot sign ML-DSA today. Biometrics only unlock
 * device-local material; they never authorize anything on chain and never replace the recovery kit.
 * Web preview: there is no secure storage on web, so nothing is persisted there (memory only).
 */
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { randomBytes, toBase64Url, fromBase64Url, wipe } from '@omega/crypto';

const K_CONTAINER = 'omega.device.omgk.v1';
const K_WRAP = 'omega.device.wrap.v1';
const K_RECOVERY_REF = 'omega.recovery.keyhash.v1';
const memory = new Map<string, string>();
const isWeb = Platform.OS === 'web';

export const SECURE_STORAGE_KIND = isWeb ? 'none (web preview: memory only)' : Platform.OS === 'ios' ? 'iOS Keychain (this device only)' : 'Android Keystore-encrypted storage';

async function put(k: string, v: string, opts: SecureStore.SecureStoreOptions = {}) {
  if (isWeb) return void memory.set(k, v);
  await SecureStore.setItemAsync(k, v, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, ...opts });
}
async function get(k: string, opts: SecureStore.SecureStoreOptions = {}) {
  if (isWeb) return memory.get(k) ?? null;
  return SecureStore.getItemAsync(k, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, ...opts });
}
async function del(k: string) {
  if (isWeb) return void memory.delete(k);
  await SecureStore.deleteItemAsync(k);
}

export async function storeDeviceContainer(container: Uint8Array, opts: { requireBiometrics: boolean }): Promise<void> {
  const wrap = randomBytes(32);
  const nonce = randomBytes(24);
  try {
    const sealed = xchacha20poly1305(wrap, nonce, new TextEncoder().encode(K_CONTAINER)).encrypt(container);
    await put(K_WRAP, toBase64Url(wrap), opts.requireBiometrics ? { requireAuthentication: true, authenticationPrompt: 'Unlock your Omega Wallet vault key' } : {});
    await put(K_CONTAINER, `${toBase64Url(nonce)}.${toBase64Url(sealed)}`);
  } finally {
    wipe(wrap);
  }
}

/** Returns the OMGK container (still passphrase-encrypted). May trigger the OS biometric prompt. */
export async function loadDeviceContainer(opts: { requireBiometrics: boolean }): Promise<Uint8Array | null> {
  const blob = await get(K_CONTAINER);
  if (!blob) return null;
  const w = await get(K_WRAP, opts.requireBiometrics ? { requireAuthentication: true, authenticationPrompt: 'Unlock your Omega Wallet vault key' } : {});
  if (!w) return null;
  const [n, s] = blob.split('.');
  const wrap = fromBase64Url(w);
  try {
    return xchacha20poly1305(wrap, fromBase64Url(n!), new TextEncoder().encode(K_CONTAINER)).decrypt(fromBase64Url(s!));
  } finally {
    wipe(wrap);
  }
}

export async function hasDeviceContainer(): Promise<boolean> {
  return (await get(K_CONTAINER)) !== null;
}

/** Public reference only (keccak256 of the recovery public key) for backup verification before a vault exists. */
export async function storeRecoveryReference(keyHash: string) {
  await put(K_RECOVERY_REF, keyHash);
}
export async function loadRecoveryReference(): Promise<string | null> {
  return get(K_RECOVERY_REF);
}

/** Local wipe. Only reachable after the explicit backup warning + typed confirmation screen. */
export async function wipeKeyMaterial(): Promise<void> {
  await del(K_CONTAINER);
  await del(K_WRAP);
  await del(K_RECOVERY_REF);
}
