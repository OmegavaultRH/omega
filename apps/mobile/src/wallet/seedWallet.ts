/**
 * Built-in wallet for the phone: key material and encryption at rest. PURE (no React Native imports) so it is
 * unit-tested in Node with synthetic phrases only.
 *
 * Same design as the extension's built-in wallet (apps/extension/src/shared/wallet.ts), adapted to a phone that has a hardware-backed keystore and biometrics:
 *
 *   secrets  = JSON { mnemonic?: string, keys: hex[] }            (BIP-39 phrase via @scure/bip39, or raw keys)
 *   DK       = 32 random bytes (OS CSPRNG)                         data key, never stored in the clear
 *   ct       = XChaCha20-Poly1305(DK, nonce, AAD=header)(secrets)
 *   password slot:  wrappedDk = XChaCha20-Poly1305(KEK, wrapNonce, AAD=header)(DK),
 *                   KEK = Argon2id(password, 16-byte salt)          (@omega/crypto deriveKek; mobile floor 19 MiB t=2)
 *   biometric slot (optional, platform layer): DK in expo-secure-store with requireAuthentication, i.e. a Keychain item
 *                   with a biometry access control (iOS) / a Keystore key bound to user authentication (Android).
 *
 * The header (version, KDF, salt, kind) is authenticated as AAD: changing any of it makes both decryptions fail.
 * Accounts (addresses + HD indices) are public and stored alongside so the app can show balances while locked; every
 * open re-derives them from the keys and refuses to sign on any mismatch. Byte buffers are zeroed after use; JS strings (the phrase while parsed) cannot be wiped.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { deriveKek, fromBase64Url, kdfWithinBounds, passphraseMeetsPolicy, randomBytes, ROLE_DEVICE, toBase64Url, wipe, type KdfParams } from '@omega/crypto';
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export const WALLET_FORMAT_VERSION = 1;
export const HD_PATH_PREFIX = "m/44'/60'/0'/0/";
export const MAX_ACCOUNTS = 20;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export class WalletError extends Error {
  constructor(
    public readonly code: 'bad_password' | 'bad_phrase' | 'bad_key' | 'weak_password' | 'format' | 'mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'WalletError';
  }
}

export interface WalletSecrets {
  mnemonic?: string;
  keys: Hex[];
}

export interface WalletAccount {
  address: `0x${string}`;
  label: string;
  kind: 'hd' | 'imported';
  index?: number;
}

export interface SealedWallet {
  v: 1;
  kdf: { kind: 'argon2id'; mKiB: number; t: number; p: number };
  salt: string;
  wrapNonce: string;
  wrappedDk: string;
  nonce: string;
  ct: string;
  hasMnemonic: boolean;
  accounts: WalletAccount[];
  createdAt: number;
}

// ------------------------------------------------------------------ phrase + keys

export function normalizeMnemonic(s: string): string {
  return s.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
}

export function isValidMnemonic(m: string): boolean {
  const n = normalizeMnemonic(m);
  const words = n.split(' ').length;
  return (words === 12 || words === 24) && validateMnemonic(n, wordlist);
}

/** 24 words (256-bit) by default; 12 words (128-bit) on request. */
export function newMnemonic(words: 12 | 24 = 24): string {
  return generateMnemonic(wordlist, words === 24 ? 256 : 128);
}

/** Lowercase word suggestions from the BIP-39 English list (import keyboard). */
export function suggestWords(prefix: string, limit = 4): string[] {
  const p = prefix.trim().toLowerCase();
  if (!p) return [];
  const out: string[] = [];
  for (const w of wordlist) {
    if (w.startsWith(p)) out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}

export function isBip39Word(w: string): boolean {
  return wordlist.includes(w.trim().toLowerCase());
}

/** BIP-32 private key at m/44'/60'/0'/0/<index>. Caller must wipe the result. */
export function hdPrivateKey(mnemonic: string, index: number): Uint8Array {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new WalletError('format', 'bad account index');
  const seed = mnemonicToSeedSync(normalizeMnemonic(mnemonic));
  try {
    const node = HDKey.fromMasterSeed(seed).derive(`${HD_PATH_PREFIX}${index}`);
    const pk = node.privateKey;
    if (!pk) throw new WalletError('format', 'key derivation failed');
    const out = pk.slice();
    node.wipePrivateData();
    return out;
  } finally {
    wipe(seed);
  }
}

export function addressOfKey(pk: Uint8Array): `0x${string}` {
  return privateKeyToAccount(bytesToHex(pk)).address;
}

export function hdAddress(mnemonic: string, index: number): `0x${string}` {
  const pk = hdPrivateKey(mnemonic, index);
  try {
    return addressOfKey(pk);
  } finally {
    wipe(pk);
  }
}

export function parsePrivateKey(s: string): Hex {
  const t = s.trim();
  const h = (/^0x/i.test(t) ? t.slice(2) : t).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new WalletError('bad_key', 'A private key is 64 hex characters.');
  const n = BigInt(`0x${h}`);
  if (n === 0n || n >= SECP256K1_N) throw new WalletError('bad_key', 'That is not a valid private key.');
  return `0x${h}`;
}

export function checkPassword(pw: string): void {
  if (!passphraseMeetsPolicy(ROLE_DEVICE, pw)) throw new WalletError('weak_password', 'Use a password of at least 10 characters.');
}

/** Rough password strength 0..4 for the meter (length + character classes; never sent anywhere). */
export function passwordStrength(pw: string): 0 | 1 | 2 | 3 | 4 {
  const n = [...pw.normalize('NFKC')].length;
  if (n < 10) return n === 0 ? 0 : 1;
  let classes = 0;
  if (/[a-z]/.test(pw)) classes++;
  if (/[A-Z]/.test(pw)) classes++;
  if (/\d/.test(pw)) classes++;
  if (/[^A-Za-z0-9]/.test(pw)) classes++;
  if (n >= 16 && classes >= 3) return 4;
  if (n >= 12 && classes >= 2) return 3;
  return 2;
}

// ------------------------------------------------------------------ sealing

const enc = new TextEncoder();
const dec = new TextDecoder();

export function accountsDigest(accounts: readonly WalletAccount[]): string {
  return accounts.map((a) => `${a.address.toLowerCase()}:${a.kind}:${a.index ?? '-'}`).join(',');
}

function aad(h: Pick<SealedWallet, 'v' | 'kdf' | 'salt' | 'hasMnemonic'>, part: 'dk' | 'secrets'): Uint8Array {
  const k = h.kdf;
  return enc.encode(`OMEGA/MOBILE/WALLET/v${h.v}|${part}|${k.kind}|${k.mKiB}|${k.t}|${k.p}|${h.salt}|${h.hasMnemonic ? 'mnemonic' : 'keys'}`);
}

/** Accounts derived from the secrets (index 0 for a phrase; each imported key). */
export function accountsFor(secrets: WalletSecrets): WalletAccount[] {
  if (secrets.mnemonic) return [{ address: hdAddress(secrets.mnemonic, 0), label: 'Account 1', kind: 'hd', index: 0 }];
  return secrets.keys.map((k, i) => ({ address: addressOfKey(hexToBytes(k)), label: `Imported ${i + 1}`, kind: 'imported' as const }));
}

/**
 * Seal new secrets under a password. Returns the record and the data key (for the optional biometric slot). The
 * caller MUST wipe `dk` when done.
 */
export function sealWallet(secrets: WalletSecrets, password: string, kdf: KdfParams, now: number, accounts?: WalletAccount[]): { record: SealedWallet; dk: Uint8Array } {
  checkPassword(password);
  if (kdf.kind !== 'argon2id') throw new WalletError('format', 'wallet encryption uses Argon2id');
  const dk = randomBytes(32);
  const salt = randomBytes(16);
  const head = { v: WALLET_FORMAT_VERSION as 1, kdf: { kind: 'argon2id' as const, mKiB: kdf.mKiB, t: kdf.t, p: kdf.p }, salt: toBase64Url(salt), hasMnemonic: !!secrets.mnemonic };
  const kek = deriveKek(password, salt, kdf);
  const wrapNonce = randomBytes(24);
  const nonce = randomBytes(24);
  const pt = enc.encode(JSON.stringify(secrets));
  try {
    const wrappedDk = xchacha20poly1305(kek, wrapNonce, aad(head, 'dk')).encrypt(dk);
    const ct = xchacha20poly1305(dk, nonce, aad(head, 'secrets')).encrypt(pt);
    const record: SealedWallet = { ...head, wrapNonce: toBase64Url(wrapNonce), wrappedDk: toBase64Url(wrappedDk), nonce: toBase64Url(nonce), ct: toBase64Url(ct), accounts: accounts ?? accountsFor(secrets), createdAt: now };
    return { record, dk };
  } finally {
    wipe(kek, pt);
  }
}

/** Password → data key. Wrong password or any edited header byte → WalletError('bad_password'). Caller wipes. */
export function unwrapWithPassword(r: SealedWallet, password: string): Uint8Array {
  if (r.v !== WALLET_FORMAT_VERSION) throw new WalletError('format', 'unknown wallet format');
  const kdf: KdfParams = { kind: 'argon2id', mKiB: r.kdf.mKiB, t: r.kdf.t, p: r.kdf.p };
  if (!kdfWithinBounds(kdf)) throw new WalletError('format', 'the stored wallet has invalid key-derivation settings');
  const kek = deriveKek(password, fromBase64Url(r.salt), kdf);
  try {
    return xchacha20poly1305(kek, fromBase64Url(r.wrapNonce), aad(r, 'dk')).decrypt(fromBase64Url(r.wrappedDk));
  } catch {
    throw new WalletError('bad_password', 'Wrong password.');
  } finally {
    wipe(kek);
  }
}

/** Data key → secrets, then check the stored public accounts still match the keys (tamper check). */
export function openWithDataKey(r: SealedWallet, dk: Uint8Array): WalletSecrets {
  let pt: Uint8Array;
  try {
    pt = xchacha20poly1305(dk, fromBase64Url(r.nonce), aad(r, 'secrets')).decrypt(fromBase64Url(r.ct));
  } catch {
    throw new WalletError('bad_password', 'The wallet could not be opened with this key.');
  }
  try {
    const o = JSON.parse(dec.decode(pt)) as { mnemonic?: unknown; keys?: unknown };
    const keys = Array.isArray(o.keys) ? o.keys.filter((k): k is Hex => typeof k === 'string' && /^0x[0-9a-f]{64}$/.test(k)) : [];
    const secrets: WalletSecrets = { ...(typeof o.mnemonic === 'string' ? { mnemonic: o.mnemonic } : {}), keys };
    verifyAccounts(r, secrets);
    return secrets;
  } finally {
    wipe(pt);
  }
}

export function verifyAccounts(r: Pick<SealedWallet, 'accounts'>, s: WalletSecrets): void {
  for (const a of r.accounts) {
    const derived = a.kind === 'hd' ? (s.mnemonic && a.index !== undefined ? hdAddress(s.mnemonic, a.index) : null) : (() => {
      for (const k of s.keys) {
        const ad = addressOfKey(hexToBytes(k));
        if (ad.toLowerCase() === a.address.toLowerCase()) return ad;
      }
      return null;
    })();
    if (!derived || derived.toLowerCase() !== a.address.toLowerCase()) throw new WalletError('mismatch', 'The stored account list does not match the keys. Nothing was signed.');
  }
}

/** Private key for one of the wallet's accounts. Caller wipes the bytes. */
export function keyForAccount(s: WalletSecrets, a: WalletAccount): Uint8Array {
  if (a.kind === 'hd') {
    if (!s.mnemonic || a.index === undefined) throw new WalletError('mismatch', 'no phrase for this account');
    return hdPrivateKey(s.mnemonic, a.index);
  }
  for (const k of s.keys) {
    const b = hexToBytes(k);
    if (addressOfKey(b).toLowerCase() === a.address.toLowerCase()) return b;
    wipe(b);
  }
  throw new WalletError('mismatch', 'no key for this account');
}

/** viem LocalAccount for signing. Holds the key in a closure; drop the reference right after use. */
export function signerFor(s: WalletSecrets, a: WalletAccount): PrivateKeyAccount {
  const pk = keyForAccount(s, a);
  try {
    return privateKeyToAccount(bytesToHex(pk));
  } finally {
    wipe(pk);
  }
}

/** Next HD account (public data only; derivation needs the phrase). */
export function nextHdAccount(s: WalletSecrets, existing: readonly WalletAccount[]): WalletAccount {
  if (!s.mnemonic) throw new WalletError('format', 'imported-key wallets cannot add accounts');
  const used = existing.filter((a) => a.kind === 'hd').map((a) => a.index ?? 0);
  const index = used.length ? Math.max(...used) + 1 : 0;
  if (existing.length >= MAX_ACCOUNTS) throw new WalletError('format', `at most ${MAX_ACCOUNTS} accounts`);
  return { address: hdAddress(s.mnemonic, index), label: `Account ${index + 1}`, kind: 'hd', index };
}

/** Re-seal the same secrets with new public accounts (adding an account changes the AAD-checked list). */
export function resealAccounts(r: SealedWallet, dk: Uint8Array, accounts: WalletAccount[]): SealedWallet {
  const secrets = openWithDataKey(r, dk);
  verifyAccounts({ accounts }, secrets);
  return { ...r, accounts };
}

/** Pick 3 distinct word positions to confirm the backup (1-based for display). */
export function backupChallenge(wordCount: number, rand: (n: number) => number): number[] {
  const out = new Set<number>();
  while (out.size < Math.min(3, wordCount)) out.add(rand(wordCount));
  return [...out].sort((a, b) => a - b);
}

export function checkBackupAnswers(mnemonic: string, positions: readonly number[], answers: readonly string[]): boolean {
  const words = normalizeMnemonic(mnemonic).split(' ');
  return positions.every((p, i) => words[p] === (answers[i] ?? '').trim().toLowerCase());
}
