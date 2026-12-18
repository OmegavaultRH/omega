/**
 * Stealth addresses: ERC-5564 scheme 1 (secp256k1 with view tags) and key derivation for ERC-6538 meta-addresses.
 *
 * What this gives: a sender who knows a recipient's public stealth meta-address can pay a fresh one-time address
 * that only the recipient can find (with the viewing key) and spend from (with the spending key). Outside observers
 * cannot tell from the chain which meta-address, and so which public identity, a stealth address belongs to.
 * What it does not give: the sender, token and amount stay public, and whoever holds the viewing key sees every
 * incoming payment. See docs/privacy/stealth-addresses.md.
 *
 * Encoding follows the deployed ecosystem (the same as the reference SDK of the singleton authors):
 *   - public keys are 33-byte compressed secp256k1 points; a meta-address is spendingPub ‖ viewingPub (66 bytes),
 *     or one 33-byte key used for both;
 *   - shared secret S = p_ephemeral · P_view (= p_view · P_ephemeral), serialized compressed (33 bytes);
 *   - s_h = keccak256(S); view tag = s_h[0]; P_stealth = P_spend + (s_h mod n)·G; p_stealth = (p_spend + s_h) mod n.
 * The ERC-5564 text leaves the serialization of S open. Its proof-of-concept notebook hashes the 64-byte x‖y form;
 * `hashSharedSecret(point, 'xy')` reproduces that notebook's published values in the tests, but every public
 * function here uses the compressed form so OMEGA interoperates with wallets already using these singletons.
 *
 * Key handling: secret keys are Uint8Array so callers can wipe them (`wipeStealthKeys`, `wipe`). Scanning needs only
 * the viewing key and the spending PUBLIC key; the stealth private key is derived on demand by `computeStealthKey`
 * and should be wiped right after signing. Nothing here logs, stores or sends keys.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { getAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { randomBytes, wipe } from './random.ts';

/** ERC-5564 scheme id for secp256k1 with view tags. */
export const STEALTH_SCHEME_ID = 1n;
const Point = secp256k1.Point;
const N = Point.Fn.ORDER;
const HALF_N = N >> 1n;

export class StealthError extends Error {
  readonly code: 'bad_meta_address' | 'bad_public_key' | 'bad_secret_key' | 'bad_signature' | 'signer_mismatch' | 'address_mismatch' | 'unsupported_scheme';
  constructor(code: StealthError['code'], message: string) {
    super(message);
    this.name = 'StealthError';
    this.code = code;
  }
}

const toHex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const bytesToBigInt = (b: Uint8Array): bigint => BigInt(`0x${bytesToHex(b) || '0'}`);
const bigIntTo32 = (x: bigint): Uint8Array => hexToBytes(x.toString(16).padStart(64, '0'));

function assertSecretKey(k: Uint8Array, what: string): void {
  if (!(k instanceof Uint8Array) || k.length !== 32 || !secp256k1.utils.isValidSecretKey(k)) throw new StealthError('bad_secret_key', `${what} is not a valid secp256k1 secret key`);
}

/** Parses and validates a compressed (33-byte) or uncompressed (65-byte) point; returns it compressed. */
export function normalizePublicKey(key: Uint8Array | string): Uint8Array {
  const b = typeof key === 'string' ? safeHex(key) : key;
  if (!b || (b.length !== 33 && b.length !== 65)) throw new StealthError('bad_public_key', 'public key must be 33 (compressed) or 65 (uncompressed) bytes');
  try {
    const p = Point.fromBytes(b);
    p.assertValidity();
    return p.toBytes(true);
  } catch {
    throw new StealthError('bad_public_key', 'public key is not a valid secp256k1 point');
  }
}

function safeHex(h: string): Uint8Array | undefined {
  const s = h.startsWith('0x') || h.startsWith('0X') ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return undefined;
  return hexToBytes(s);
}

/** keccak256 of the shared secret point. 'compressed' is what OMEGA uses; 'xy' only reproduces the ERC's notebook. */
export function hashSharedSecret(sharedPoint: Uint8Array, encoding: 'compressed' | 'xy' = 'compressed'): Uint8Array {
  const p = Point.fromBytes(sharedPoint);
  const bytes = encoding === 'compressed' ? p.toBytes(true) : p.toBytes(false).subarray(1);
  return keccak_256(bytes);
}

function hashedScalar(hashed: Uint8Array): bigint {
  const h = bytesToBigInt(hashed) % N;
  // Probability ~2^-256; refuse rather than produce a stealth key equal to the spending key.
  if (h === 0n) throw new StealthError('bad_secret_key', 'hashed shared secret reduces to zero');
  return h;
}

/** Ethereum address of a public key (any encoding). */
export function publicKeyToAddress(pub: Uint8Array): `0x${string}` {
  const unc = Point.fromBytes(pub).toBytes(false);
  return getAddress(`0x${bytesToHex(keccak_256(unc.subarray(1)).subarray(12))}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Meta-address
// ---------------------------------------------------------------------------------------------------------------

export interface StealthMetaAddress {
  spendingPublicKey: Uint8Array;
  viewingPublicKey: Uint8Array;
  /** 0x + 66 bytes: spendingPub ‖ viewingPub, compressed. What ERC-6538 `registerKeys` stores. */
  hex: Hex;
}

export function encodeStealthMetaAddress(spendingPublicKey: Uint8Array | string, viewingPublicKey: Uint8Array | string): Hex {
  const s = normalizePublicKey(spendingPublicKey);
  const v = normalizePublicKey(viewingPublicKey);
  const out = new Uint8Array(66);
  out.set(s, 0);
  out.set(v, 33);
  return toHex(out);
}

/** `st:<chain>:0x…` (ERC-5564 §"Stealth meta-address format"). The chain label is informational. */
export function formatStealthMetaAddressUri(meta: Hex, chainLabel = 'eth'): string {
  if (!/^[a-z0-9-]{1,32}$/.test(chainLabel)) throw new StealthError('bad_meta_address', 'chain label must be short lowercase text');
  const m = parseStealthMetaAddress(meta);
  return `st:${chainLabel}:${m.hex}`;
}

/**
 * Accepts `st:<chain>:0x…` or raw hex (33 or 66 bytes, compressed keys). Every key is checked to be on the curve:
 * a malformed meta-address would otherwise produce an address nobody can spend from.
 */
export function parseStealthMetaAddress(input: string): StealthMetaAddress {
  let raw = input.trim();
  const uri = /^st:([a-z0-9-]{1,32}):(0x[0-9a-fA-F]+)$/.exec(raw);
  if (uri) raw = uri[2]!;
  else if (raw.startsWith('st:')) throw new StealthError('bad_meta_address', 'stealth meta-address URI must be st:<chain>:0x<keys>');
  const b = /^0x[0-9a-fA-F]*$/.test(raw) ? safeHex(raw) : undefined;
  if (!b || (b.length !== 33 && b.length !== 66)) throw new StealthError('bad_meta_address', 'stealth meta-address must be 33 or 66 bytes of compressed public keys');
  let spendingPublicKey: Uint8Array;
  let viewingPublicKey: Uint8Array;
  try {
    spendingPublicKey = normalizePublicKey(b.subarray(0, 33));
    viewingPublicKey = b.length === 66 ? normalizePublicKey(b.subarray(33)) : spendingPublicKey;
  } catch {
    throw new StealthError('bad_meta_address', 'stealth meta-address contains an invalid public key');
  }
  if (b[0] !== spendingPublicKey[0] || (b.length === 66 && b[33] !== viewingPublicKey[0])) throw new StealthError('bad_meta_address', 'keys must be compressed');
  return { spendingPublicKey, viewingPublicKey, hex: encodeStealthMetaAddress(spendingPublicKey, viewingPublicKey) };
}

export function isStealthMetaAddress(input: string): boolean {
  try {
    parseStealthMetaAddress(input);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Keys: derived from a wallet signature over fixed EIP-712 typed data, so the user can recover them from the wallet
// ---------------------------------------------------------------------------------------------------------------

export interface StealthKeys {
  /** Secret. Spends every stealth payment. Keep it out of memory unless a payment is being moved. */
  spendingKey: Uint8Array;
  /** Secret. Reveals every incoming stealth payment to whoever holds it (it cannot spend). */
  viewingKey: Uint8Array;
  spendingPublicKey: Uint8Array;
  viewingPublicKey: Uint8Array;
  stealthMetaAddress: Hex;
}

/** What scanning needs: the viewing key and the spending public key. No spending authority. */
export interface StealthViewer {
  viewingKey: Uint8Array;
  spendingPublicKey: Uint8Array;
}

export const STEALTH_KEYS_DOMAIN = { name: 'OMEGA Stealth Keys', version: '1' } as const;
export const STEALTH_KEYS_TYPES = {
  StealthKeys: [
    { name: 'purpose', type: 'string' },
    { name: 'account', type: 'address' },
    { name: 'schemeId', type: 'uint256' },
    { name: 'keyVersion', type: 'uint256' },
  ],
} as const;
export const STEALTH_KEYS_PURPOSE =
  'Create the keys for receiving private payments (ERC-5564 stealth addresses) in OMEGA. Only sign this inside OMEGA: anyone who gets this signature can see and spend those payments.';

/**
 * The fixed typed data a wallet signs to derive (and later re-derive) the stealth keys. No chainId and no verifying
 * contract: the same keys work on every chain. Bound to the account so a signature for one account is useless for
 * another. Never ask the wallet to sign this outside OMEGA's own key setup or recovery screen.
 */
export function stealthKeysTypedData(account: `0x${string}`) {
  return {
    domain: STEALTH_KEYS_DOMAIN,
    types: STEALTH_KEYS_TYPES,
    primaryType: 'StealthKeys' as const,
    message: { purpose: STEALTH_KEYS_PURPOSE, account: getAddress(account), schemeId: STEALTH_SCHEME_ID, keyVersion: 1n },
  };
}

/**
 * spendingKey = keccak256(r), viewingKey = keccak256(s) of a 65-byte signature (the same split as the reference SDK).
 * High-s signatures are refused: an ECDSA signature has two valid s values, and accepting both would let one wallet
 * signature yield two different key sets. RFC 6979 wallets (every mainstream EOA wallet) sign deterministically with
 * low s, so the same account always gets the same keys back. Smart-contract (ERC-1271) signatures are not
 * deterministic and are not accepted (`stealthKeysFromWalletSignature` checks the signer is the EOA).
 */
export function deriveStealthKeysFromSignature(signature: Hex | Uint8Array): StealthKeys {
  const sig = typeof signature === 'string' ? safeHex(signature) : signature;
  if (!sig || sig.length !== 65) throw new StealthError('bad_signature', 'signature must be 65 bytes (r ‖ s ‖ v)');
  const r = sig.subarray(0, 32);
  const s = sig.subarray(32, 64);
  const rN = bytesToBigInt(r);
  const sN = bytesToBigInt(s);
  if (rN === 0n || rN >= N || sN === 0n || sN >= N) throw new StealthError('bad_signature', 'signature r or s out of range');
  if (sN > HALF_N) throw new StealthError('bad_signature', 'high-s signature refused (not canonical)');
  const spendingKey = keccak_256(r);
  const viewingKey = keccak_256(s);
  try {
    assertSecretKey(spendingKey, 'derived spending key');
    assertSecretKey(viewingKey, 'derived viewing key');
  } catch (e) {
    wipe(spendingKey);
    wipe(viewingKey);
    throw e;
  }
  return keysFromSecrets(spendingKey, viewingKey);
}

function keysFromSecrets(spendingKey: Uint8Array, viewingKey: Uint8Array): StealthKeys {
  const spendingPublicKey = secp256k1.getPublicKey(spendingKey, true);
  const viewingPublicKey = secp256k1.getPublicKey(viewingKey, true);
  return { spendingKey, viewingKey, spendingPublicKey, viewingPublicKey, stealthMetaAddress: encodeStealthMetaAddress(spendingPublicKey, viewingPublicKey) };
}

/** For tests and local tools only: keys from explicit secrets (copied). Production keys come from the signature. */
export function stealthKeysFromSecrets(spendingKey: Uint8Array, viewingKey: Uint8Array): StealthKeys {
  assertSecretKey(spendingKey, 'spending key');
  assertSecretKey(viewingKey, 'viewing key');
  return keysFromSecrets(spendingKey.slice(), viewingKey.slice());
}

/**
 * Checks that `signature` is `account`'s EOA signature over `stealthKeysTypedData(account)`, then derives the keys.
 * Refuses anything else, so a mistyped or foreign signature never becomes a key set the user cannot recover.
 */
export async function stealthKeysFromWalletSignature(account: `0x${string}`, signature: Hex): Promise<StealthKeys> {
  let signer: `0x${string}`;
  try {
    signer = await recoverTypedDataAddress({ ...stealthKeysTypedData(account), signature });
  } catch {
    throw new StealthError('bad_signature', 'could not recover the signer of the stealth key signature');
  }
  if (signer.toLowerCase() !== account.toLowerCase()) throw new StealthError('signer_mismatch', 'the signature was not made by this account');
  return deriveStealthKeysFromSignature(signature);
}

export function viewerOf(keys: StealthKeys): StealthViewer {
  return { viewingKey: keys.viewingKey.slice(), spendingPublicKey: keys.spendingPublicKey.slice() };
}

export function wipeStealthKeys(keys: Partial<Pick<StealthKeys, 'spendingKey' | 'viewingKey'>>): void {
  if (keys.spendingKey) wipe(keys.spendingKey);
  if (keys.viewingKey) wipe(keys.viewingKey);
}

// ---------------------------------------------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------------------------------------------

export interface GeneratedStealthAddress {
  stealthAddress: `0x${string}`;
  /** 33-byte compressed ephemeral public key, as announced. */
  ephemeralPublicKey: Hex;
  /** First byte of keccak256(shared secret); first byte of the announcement metadata. */
  viewTag: number;
  schemeId: bigint;
}

function randomSecretKey(): Uint8Array {
  for (let i = 0; i < 16; i++) {
    const k = randomBytes(32);
    if (secp256k1.utils.isValidSecretKey(k)) return k;
    wipe(k);
  }
  throw new StealthError('bad_secret_key', 'could not draw a valid ephemeral key');
}

/**
 * generateStealthAddress (ERC-5564 scheme 1). A fresh ephemeral key is drawn from the CSPRNG and wiped after use.
 * `ephemeralKey` is for test vectors only; reusing one links payments together.
 */
export function generateStealthAddress(stealthMetaAddress: string, opts: { ephemeralKey?: Uint8Array } = {}): GeneratedStealthAddress {
  const meta = parseStealthMetaAddress(stealthMetaAddress);
  const eph = opts.ephemeralKey ? opts.ephemeralKey.slice() : randomSecretKey();
  try {
    assertSecretKey(eph, 'ephemeral key');
    const ephemeralPublicKey = secp256k1.getPublicKey(eph, true);
    const shared = secp256k1.getSharedSecret(eph, meta.viewingPublicKey, true);
    const hashed = hashSharedSecret(shared);
    wipe(shared);
    const viewTag = hashed[0]!;
    const stealthPub = Point.fromBytes(meta.spendingPublicKey).add(Point.BASE.multiply(hashedScalar(hashed)));
    wipe(hashed);
    return { stealthAddress: publicKeyToAddress(stealthPub.toBytes(false)), ephemeralPublicKey: toHex(ephemeralPublicKey), viewTag, schemeId: STEALTH_SCHEME_ID };
  } finally {
    wipe(eph);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Recipient
// ---------------------------------------------------------------------------------------------------------------

/** The fields of an ERC-5564 Announcement a scanner needs (chain-agnostic; @omega/chain decodes the logs). */
export interface AnnouncementLike {
  schemeId: bigint;
  stealthAddress: `0x${string}`;
  ephemeralPubKey: Hex;
  metadata: Hex;
}

/** First metadata byte, or undefined if the metadata is empty (then the full check runs, without the fast path). */
export function viewTagOf(metadata: Hex): number | undefined {
  return /^0x[0-9a-fA-F]{2}/.test(metadata) ? parseInt(metadata.slice(2, 4), 16) : undefined;
}

type CheckResult = { match: false; viewTagHit: boolean } | { match: true; viewTagHit: boolean };

function check(a: AnnouncementLike, viewer: StealthViewer): CheckResult {
  if (a.schemeId !== STEALTH_SCHEME_ID) return { match: false, viewTagHit: false };
  let eph: Uint8Array;
  try {
    eph = normalizePublicKey(a.ephemeralPubKey);
  } catch {
    return { match: false, viewTagHit: false }; // spam / malformed announcements must not stop a scan
  }
  const shared = secp256k1.getSharedSecret(viewer.viewingKey, eph, true);
  const hashed = hashSharedSecret(shared);
  wipe(shared);
  try {
    const tag = viewTagOf(a.metadata);
    if (tag !== undefined && tag !== hashed[0]) return { match: false, viewTagHit: false };
    const stealthPub = Point.fromBytes(viewer.spendingPublicKey).add(Point.BASE.multiply(hashedScalar(hashed)));
    const derived = publicKeyToAddress(stealthPub.toBytes(false));
    return { match: derived.toLowerCase() === a.stealthAddress.toLowerCase(), viewTagHit: true };
  } finally {
    wipe(hashed);
  }
}

/** checkStealthAddress (ERC-5564): view-tag fast path, then the full derivation. Never throws on bad announcements. */
export function checkStealthAddress(a: AnnouncementLike, viewer: StealthViewer): boolean {
  assertSecretKey(viewer.viewingKey, 'viewing key');
  normalizePublicKey(viewer.spendingPublicKey);
  return check(a, viewer).match;
}

export interface StealthScanResult<T extends AnnouncementLike> {
  matches: T[];
  scanned: number;
  /** Announcements whose view tag matched (about 1 in 256 of the ones that are not yours). */
  viewTagHits: number;
  skippedOtherScheme: number;
}

/** Filters announcements down to the ones paying this viewer. Pure and local: nothing is sent anywhere. */
export function scanAnnouncements<T extends AnnouncementLike>(announcements: readonly T[], viewer: StealthViewer): StealthScanResult<T> {
  assertSecretKey(viewer.viewingKey, 'viewing key');
  normalizePublicKey(viewer.spendingPublicKey);
  const matches: T[] = [];
  let viewTagHits = 0;
  let skippedOtherScheme = 0;
  for (const a of announcements) {
    if (a.schemeId !== STEALTH_SCHEME_ID) {
      skippedOtherScheme++;
      continue;
    }
    const r = check(a, viewer);
    if (r.viewTagHit) viewTagHits++;
    if (r.match) matches.push(a);
  }
  return { matches, scanned: announcements.length, viewTagHits, skippedOtherScheme };
}

/**
 * computeStealthKey (ERC-5564): p_stealth = (p_spend + s_h) mod n. Checks the result controls `stealthAddress` and
 * throws otherwise. The caller owns the returned key: sign, then `wipe` it.
 */
export function computeStealthKey(a: Pick<AnnouncementLike, 'stealthAddress' | 'ephemeralPubKey'>, keys: Pick<StealthKeys, 'spendingKey' | 'viewingKey'>): Uint8Array {
  assertSecretKey(keys.spendingKey, 'spending key');
  assertSecretKey(keys.viewingKey, 'viewing key');
  const eph = normalizePublicKey(a.ephemeralPubKey);
  const shared = secp256k1.getSharedSecret(keys.viewingKey, eph, true);
  const hashed = hashSharedSecret(shared);
  wipe(shared);
  const h = hashedScalar(hashed);
  wipe(hashed);
  const out = bigIntTo32((bytesToBigInt(keys.spendingKey) + h) % N);
  if (publicKeyToAddress(secp256k1.getPublicKey(out, true)).toLowerCase() !== a.stealthAddress.toLowerCase()) {
    wipe(out);
    throw new StealthError('address_mismatch', 'these keys do not control that stealth address');
  }
  return out;
}
