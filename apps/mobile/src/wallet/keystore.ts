/**
 * Where the built-in wallet lives on the phone (expo-secure-store):
 *   - `omega.wallet.sealed.v1`: the sealed record (src/wallet/seedWallet.ts): ciphertext + public account list.
 *     iOS Keychain, kSecAttrAccessibleWhenUnlockedThisDeviceOnly (no iCloud, not in backups);
 *     Android: AES key in the Android Keystore, app-private storage, allowBackup=false (app.json).
 *   - `omega.wallet.bio.v1` (only if the user turns on Face ID / fingerprint): the 32-byte data key stored with
 *     `requireAuthentication`, so the OS demands a biometric check before releasing it. Removing a fingerprint or
 *     re-enrolling Face ID invalidates it; the password always still works.
 * Web preview: there is no secure storage on web; the wallet is kept in memory only and is gone on reload.
 */
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { fromBase64Url, toBase64Url } from '@omega/crypto';
import type { SealedWallet } from './seedWallet';

const K_SEALED = 'omega.wallet.sealed.v1';
const K_BIO = 'omega.wallet.bio.v1';
const isWeb = Platform.OS === 'web';
const memory = new Map<string, string>();
const base: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const bioOpts: SecureStore.SecureStoreOptions = { ...base, requireAuthentication: true, authenticationPrompt: 'Unlock your Omega Wallet' };

export const WALLET_STORAGE_KIND = isWeb ? 'Memory only (web preview)' : Platform.OS === 'ios' ? 'iOS Keychain · this device only' : 'Android Keystore · this device only';

export async function saveSealed(r: SealedWallet): Promise<void> {
  const v = JSON.stringify(r);
  if (isWeb) return void memory.set(K_SEALED, v);
  await SecureStore.setItemAsync(K_SEALED, v, base);
}

export async function loadSealed(): Promise<SealedWallet | null> {
  const v = isWeb ? (memory.get(K_SEALED) ?? null) : await SecureStore.getItemAsync(K_SEALED, base);
  if (!v) return null;
  try {
    return JSON.parse(v) as SealedWallet;
  } catch {
    return null;
  }
}

export async function saveBioKey(dk: Uint8Array): Promise<void> {
  if (isWeb) throw new Error('Biometric unlock is not available in the web preview.');
  await SecureStore.setItemAsync(K_BIO, toBase64Url(dk), bioOpts);
}

/** Triggers the OS biometric prompt. Null if cancelled, not set up or invalidated by an enrolment change. */
export async function loadBioKey(): Promise<Uint8Array | null> {
  if (isWeb) return null;
  try {
    const v = await SecureStore.getItemAsync(K_BIO, bioOpts);
    return v ? fromBase64Url(v) : null;
  } catch {
    return null;
  }
}

export async function deleteBioKey(): Promise<void> {
  if (isWeb) return;
  await SecureStore.deleteItemAsync(K_BIO, bioOpts).catch(() => undefined);
}

export async function deleteWalletStorage(): Promise<void> {
  memory.clear();
  if (isWeb) return;
  await SecureStore.deleteItemAsync(K_SEALED, base).catch(() => undefined);
  await deleteBioKey();
}
