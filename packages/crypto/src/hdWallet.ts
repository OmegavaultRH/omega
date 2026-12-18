/**
 * Built-in EVM wallet: pure key material and encryption-at-rest helpers, shared by the browser extension
 * (apps/extension/src/shared/wallet.ts) and the web app's built-in wallet (apps/web/src/wallet/builtin). One
 * implementation, one on-disk format.
 *
 * - BIP-39 English phrases (12 or 24 words, checksum checked), BIP-32 at m/44'/60'/0'/0/<i>.
 * - Sealed record: Argon2id(password, random 16-byte salt) via deriveKek → AES-256-GCM, 12-byte random nonce, the header
 *   (version, KDF params, salt, kind) is the AAD, so editing any of them makes decryption fail.
 *   Plaintext = JSON { mnemonic?: string, keys: hex[] } (imported raw keys).
 * - Byte buffers are zeroed after use. JS strings (the phrase) cannot be wiped.
 *
 * Errors are WalletCryptoError with a stable `code` ('invalid_payload' | 'internal' | 'bad_passphrase' | 'weak_kdf');
 * callers map them to their own error type.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { bytesToHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ContainerError, ROLE_DEVICE, deriveKek, fromBase64Url, kdfMeetsPolicy, kdfWithinBounds, toBase64Url, type KdfParams } from './container.ts';
import { randomBytes, wipe } from './random.ts';

export const WALLET_FORMAT_VERSION = 1;
export const HD_PATH_PREFIX = "m/44'/60'/0'/0/";

export type WalletCryptoErrorCode = 'invalid_payload' | 'internal' | 'bad_passphrase' | 'weak_kdf';

export class WalletCryptoError extends Error {
  constructor(readonly code: WalletCryptoErrorCode, message: string) {
    super(message);
    this.name = 'WalletCryptoError';
  }
}

export interface WalletSecrets {
  mnemonic?: string;
  keys: Hex[];
}

/** The encrypted part of a wallet record (header + ciphertext). */
export interface SealedWallet {
  v: number;
  kdf: { kind: 'argon2id'; mKiB: number; t: number; p: number };
  salt: string;
  nonce: string;
  ct: string;
  hasMnemonic: boolean;
}

export const kdfText = (k: KdfParams) => (k.kind === 'argon2id' ? `argon2id m=${k.mKiB}KiB t=${k.t} p=${k.p}` : `scrypt logN=${k.log2N} r=${k.r} p=${k.p}`);

/** Lowercase, single-spaced, NFKD. Does not validate. */
export function normalizeMnemonic(s: string): string {
  return s.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
}

export function isValidMnemonic(m: string): boolean {
  const n = normalizeMnemonic(m);
  const words = n.split(' ').length;
  return (words === 12 || words === 24) && validateMnemonic(n, wordlist);
}

/** A fresh phrase from the platform CSPRNG. 24 words by default; 12 words (128-bit) on request. */
export function newMnemonic(words: 12 | 24 = 24): string {
  return generateMnemonic(wordlist, words === 12 ? 128 : 256);
}

/** True when `w` is a word of the BIP-39 English list (for input hints; the checksum is checked separately). */
export function isMnemonicWord(w: string): boolean {
  return wordlist.includes(w.normalize('NFKD').trim().toLowerCase());
}

/** BIP-32 private key at m/44'/60'/0'/0/<index>. Caller must wipe the result. */
export function hdPrivateKey(mnemonic: string, index: number): Uint8Array {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new WalletCryptoError('invalid_payload', 'bad account index');
  const seed = mnemonicToSeedSync(normalizeMnemonic(mnemonic));
  try {
    const node = HDKey.fromMasterSeed(seed).derive(`${HD_PATH_PREFIX}${index}`);
    const pk = node.privateKey;
    if (!pk) throw new WalletCryptoError('internal', 'key derivation failed');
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
  if (!/^[0-9a-f]{64}$/.test(h)) throw new WalletCryptoError('invalid_payload', 'a private key is 64 hex characters');
  const n = BigInt(`0x${h}`);
  // secp256k1 order
  if (n === 0n || n >= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n) throw new WalletCryptoError('invalid_payload', 'not a valid secp256k1 private key');
  return `0x${h}`;
}

function aadOf(r: Pick<SealedWallet, 'v' | 'kdf' | 'salt' | 'hasMnemonic'>): Uint8Array {
  const k = r.kdf;
  return new TextEncoder().encode(`OMEGA/EXT/WALLET/v${r.v}|${k.kind}|${k.mKiB}|${k.t}|${k.p}|${r.salt}|${r.hasMnemonic ? 'mnemonic' : 'keys'}`);
}

/** Encrypt secrets under a password. Returns the header + ciphertext fields of a wallet record. */
export function sealSecrets(secrets: WalletSecrets, password: string, kdf: KdfParams): SealedWallet {
  if (kdf.kind !== 'argon2id') throw new WalletCryptoError('internal', 'wallet encryption uses Argon2id');
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const head = { v: WALLET_FORMAT_VERSION, kdf: { kind: 'argon2id' as const, mKiB: kdf.mKiB, t: kdf.t, p: kdf.p }, salt: toBase64Url(salt), hasMnemonic: !!secrets.mnemonic };
  const kek = deriveKek(password, salt, kdf);
  const pt = new TextEncoder().encode(JSON.stringify(secrets));
  try {
    const ct = gcm(kek, nonce, aadOf(head)).encrypt(pt);
    return { ...head, nonce: toBase64Url(nonce), ct: toBase64Url(ct) };
  } finally {
    wipe(kek, pt);
  }
}

/** Decrypt. Wrong password or any edited header/ciphertext byte → bad_passphrase. Out-of-bounds KDF → internal. */
export function openSecrets(r: SealedWallet, password: string, opts: { allowWeakKdf?: boolean } = {}): WalletSecrets {
  if (r.v !== WALLET_FORMAT_VERSION) throw new WalletCryptoError('internal', 'unknown wallet format');
  const kdf: KdfParams = { kind: 'argon2id', mKiB: r.kdf.mKiB, t: r.kdf.t, p: r.kdf.p };
  if (!kdfWithinBounds(kdf)) throw new WalletCryptoError('internal', 'the stored wallet has invalid key-derivation settings');
  if (!opts.allowWeakKdf && !kdfMeetsPolicy(ROLE_DEVICE, kdf)) throw new WalletCryptoError('weak_kdf', 'the stored wallet uses key-derivation settings below the current minimum');
  let kek: Uint8Array;
  try {
    kek = deriveKek(password, fromBase64Url(r.salt), kdf);
  } catch (e) {
    if (e instanceof ContainerError) throw new WalletCryptoError('internal', 'the stored wallet has invalid key-derivation settings');
    throw e;
  }
  let pt: Uint8Array | undefined;
  try {
    pt = gcm(kek, fromBase64Url(r.nonce), aadOf(r)).decrypt(fromBase64Url(r.ct));
  } catch {
    throw new WalletCryptoError('bad_passphrase', 'wrong password');
  } finally {
    wipe(kek);
  }
  try {
    return parseSecrets(pt);
  } finally {
    wipe(pt);
  }
}

/** Parse the plaintext JSON; unknown fields and malformed keys are dropped. */
export function parseSecrets(pt: Uint8Array): WalletSecrets {
  const o = JSON.parse(new TextDecoder().decode(pt)) as { mnemonic?: unknown; keys?: unknown };
  const keys = Array.isArray(o.keys) ? o.keys.filter((k): k is Hex => typeof k === 'string' && /^0x[0-9a-f]{64}$/.test(k)) : [];
  return { ...(typeof o.mnemonic === 'string' ? { mnemonic: o.mnemonic } : {}), keys };
}

/** Wrap secrets under a fresh random session key (the unlocked state). `ad` separates uses. Caller wipes the key. */
export function wrapSession(secrets: WalletSecrets, ad: Uint8Array): { sessionKey: Uint8Array; nonce: Uint8Array; wrapped: Uint8Array } {
  const sessionKey = randomBytes(32);
  const nonce = randomBytes(12);
  const pt = new TextEncoder().encode(JSON.stringify(secrets));
  try {
    return { sessionKey, nonce, wrapped: gcm(sessionKey, nonce, ad).encrypt(pt) };
  } finally {
    wipe(pt);
  }
}

export function unwrapSession(sessionKey: Uint8Array, nonce: Uint8Array, wrapped: Uint8Array, ad: Uint8Array): WalletSecrets {
  const pt = gcm(sessionKey, nonce, ad).decrypt(wrapped);
  try {
    return parseSecrets(pt);
  } finally {
    wipe(pt);
  }
}
