/**
 * QR pairing — docs/key-lifecycle.md §5. Device A (existing, unlocked) shows a QR-OFFER; device B generates
 * its own key, answers with a RESPONSE carrying its public key and a proof of possession bound to
 * challengeHash; both screens show the same 6-digit SAS; A then signs ENROLL_DEVICE
 * (dataHash = keyHashB, extra = challengeHash). The pairing itself grants nothing on chain.
 *
 *   QR-OFFER  omega-pair:v1?c=<chainId>&v=<vault lowercase>&s=<sessionId 32 hex>&ch=<challenge 64 hex>&e=<expiry unix>&a=<A keyHash first 8 bytes, 16 hex>
 *   PAIRING_TYPEHASH = keccak256("OmegaPairing(uint256 chainId,address vault,bytes16 sessionId,bytes32 challenge,bytes32 newDeviceKeyHash,bytes32 deviceLabelHash,uint64 expiry)")
 *   challengeHash = keccak256(abi.encode(PAIRING_TYPEHASH, chainId, vault, sessionId, challenge, newDeviceKeyHash, keccak256(utf8(label)), expiry))
 *   SAS = uint32_be(keccak256(utf8("OMEGA/SAS/v1") ‖ challengeHash)[0..4]) mod 1_000_000  → "123 456"
 *   RESPONSE = 0x01 ‖ sessionId(16) ‖ pkB(1952) ‖ popSig(3309) ‖ labelLen(1, ≤64) ‖ label
 *   frames:  omega-pairresp:v1/<i>/<n>/<base64url chunk ≤ 600 B of RESPONSE>
 */
import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { MLDSA65, mldsaKeygen, deviceKeyHash, isAcceptableMldsa65PublicKey, mldsaSign, mldsaVerify, OMEGA_VAULT_CONTEXT } from './mldsa.ts';
import { possessionDigest, buildVaultAction, type VaultAction } from './authPayload.ts';
import { randomBytes, wipe } from './random.ts';
import { DEVICE_KDF_DEFAULT, fromBase64Url, passphraseMeetsPolicy, ROLE_DEVICE, sealContainer, toBase64Url, type KdfParams } from './container.ts';

import { utf8Decode } from './utf8.ts';

export const PAIRING_TYPE = 'OmegaPairing(uint256 chainId,address vault,bytes16 sessionId,bytes32 challenge,bytes32 newDeviceKeyHash,bytes32 deviceLabelHash,uint64 expiry)';
export const PAIRING_TYPEHASH = keccak256(toBytes(PAIRING_TYPE));
export const PAIRING_SESSION_SECONDS = 300;
export const PAIRING_MAX_FUTURE_SECONDS = 600;
export const FRAME_CHUNK_BYTES = 600;

export class PairingError extends Error {
  readonly code: 'format' | 'version' | 'unsupported_chain' | 'expired' | 'too_far_future' | 'unknown_session' | 'session_used' | 'bad_possession' | 'label';
  constructor(code: PairingError['code'], message: string) {
    super(message);
    this.name = 'PairingError';
    this.code = code;
  }
}

export interface PairingOffer {
  chainId: number;
  vault: `0x${string}`;
  sessionId: Hex; // 16 bytes
  challenge: Hex; // 32 bytes
  expiry: bigint; // unix seconds
  /** First 8 bytes of A's keyHash (16 hex, no 0x). */
  approverKeyPrefix: string;
}

/** Device A: create a new single-use session (expiry = now + 300 s). */
export function createPairingOffer(input: { chainId: number; vault: `0x${string}`; approverKeyHash: Hex; nowSeconds: bigint }): PairingOffer {
  return {
    chainId: input.chainId,
    vault: input.vault.toLowerCase() as `0x${string}`,
    sessionId: `0x${bytesToHex(randomBytes(16))}`,
    challenge: `0x${bytesToHex(randomBytes(32))}`,
    expiry: input.nowSeconds + BigInt(PAIRING_SESSION_SECONDS),
    approverKeyPrefix: input.approverKeyHash.slice(2, 18).toLowerCase(),
  };
}

export function encodePairingOffer(o: PairingOffer): string {
  return `omega-pair:v1?c=${o.chainId}&v=${o.vault.toLowerCase()}&s=${o.sessionId.slice(2).toLowerCase()}&ch=${o.challenge.slice(2).toLowerCase()}&e=${o.expiry}&a=${o.approverKeyPrefix}`;
}

/** Device B: strict parse (§5.1). */
export function parsePairingOffer(uri: string, opts: { supportedChainIds: readonly number[]; nowSeconds: bigint }): PairingOffer {
  const m = /^omega-pair:(v\d+)\?(.*)$/.exec(uri.trim());
  if (!m) throw new PairingError('format', 'not an OMEGA pairing code');
  if (m[1] !== 'v1') throw new PairingError('version', `unsupported pairing version ${m[1]}`);
  const q = new Map<string, string>();
  for (const part of (m[2] ?? '').split('&')) {
    const [k, v, ...rest] = part.split('=');
    if (!k || v === undefined || rest.length || q.has(k)) throw new PairingError('format', 'malformed query');
    q.set(k, v);
  }
  const need = (k: string, re: RegExp) => {
    const v = q.get(k);
    if (v === undefined) throw new PairingError('format', `missing field ${k}`);
    if (!re.test(v)) throw new PairingError('format', `malformed field ${k}`);
    return v;
  };
  const c = need('c', /^[1-9]\d{0,15}$/);
  const v = need('v', /^0x[0-9a-f]{40}$/);
  const s = need('s', /^[0-9a-f]{32}$/);
  const ch = need('ch', /^[0-9a-f]{64}$/);
  const e = need('e', /^[1-9]\d{0,19}$/);
  const a = need('a', /^[0-9a-f]{16}$/);
  const chainId = Number(c);
  if (!opts.supportedChainIds.includes(chainId)) throw new PairingError('unsupported_chain', `chain ${chainId} is not supported`);
  const expiry = BigInt(e);
  if (expiry < opts.nowSeconds) throw new PairingError('expired', 'pairing offer expired');
  if (expiry > opts.nowSeconds + BigInt(PAIRING_MAX_FUTURE_SECONDS)) throw new PairingError('too_far_future', 'pairing offer expiry too far in the future');
  return { chainId, vault: v as `0x${string}`, sessionId: `0x${s}`, challenge: `0x${ch}`, expiry, approverKeyPrefix: a };
}

/**
 * Device labels are shown next to the SAS and must not have invisible variants: otherwise a MITM who saw the offer
 * grinds `label + <invisible suffix>` until its own key gives the same 6-digit SAS (a collision took ~40k tries,
 * <1 s, in red team RT-K3) while the label still looks identical. Allowed: NFC-normalised letters, marks attached to
 * letters, digits, punctuation, symbols and single inner ASCII spaces. Refused: controls, format characters (Cf:
 * bidi, zero-width, word joiner, BOM, ALM…), variation selectors, combining grapheme joiner, every space other than
 * U+0020, line/paragraph separators, leading/trailing/double spaces.
 */
function checkLabel(label: string): Uint8Array {
  const b = new TextEncoder().encode(label);
  if (b.length > 64) throw new PairingError('label', 'label longer than 64 bytes');
  if (/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u.test(label)) {
    throw new PairingError('label', 'label contains control, invisible or bidi characters');
  }
  if (/[^\S ]|\p{Zs}/u.test(label.replace(/ /g, ''))) throw new PairingError('label', 'label may only use plain spaces');
  if (/^ | $|  /.test(label)) throw new PairingError('label', 'label has leading, trailing or repeated spaces');
  if (label.normalize('NFC') !== label) throw new PairingError('label', 'label is not NFC-normalised');
  return b;
}

/**
 * 64-bit fingerprint of the new device's key hash (first and last 4 bytes, key-lifecycle §7). Both screens show it
 * next to the SAS: the 6-digit SAS alone is only 20 bits and can be ground offline by anyone who saw the offer QR.
 */
export function pairingFingerprint(keyHash: Hex): string {
  const h = keyHash.slice(2).toUpperCase();
  return `${h.slice(0, 4)} ${h.slice(4, 8)} … ${h.slice(-8, -4)} ${h.slice(-4)}`;
}

export function pairingChallengeHash(o: Pick<PairingOffer, 'chainId' | 'vault' | 'sessionId' | 'challenge' | 'expiry'>, newDeviceKeyHash: Hex, label: string): Hex {
  checkLabel(label);
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'bytes16' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint64' }],
      [PAIRING_TYPEHASH, BigInt(o.chainId), o.vault, o.sessionId, o.challenge, newDeviceKeyHash, keccak256(toBytes(label)), o.expiry],
    ),
  );
}

/** 6-digit SAS as a number string with a thin grouping space, e.g. "123 456". */
export function pairingSas(challengeHash: Hex): string {
  const h = hexToBytes(keccak256(new Uint8Array([...new TextEncoder().encode('OMEGA/SAS/v1'), ...hexToBytes(challengeHash.slice(2))])).slice(2));
  const n = (((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0) % 1_000_000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

export interface PairingResponse {
  version: 1;
  sessionId: Hex;
  publicKey: Uint8Array;
  possessionSignature: Uint8Array;
  label: string;
}

/** Device B: build RESPONSE with proof of possession over possessionDigest(ROLE_DEVICE, keyHashB, challengeHash). */
export function createPairingResponse(offer: PairingOffer, key: { publicKey: Uint8Array; secretKey: Uint8Array }, label: string): { response: PairingResponse; keyHash: Hex; challengeHash: Hex; sas: string; fingerprint: string } {
  const keyHash = deviceKeyHash(key.publicKey);
  const challengeHash = pairingChallengeHash(offer, keyHash, label);
  const digest = possessionDigest({ chainId: offer.chainId, vault: offer.vault }, 1, keyHash, challengeHash);
  const possessionSignature = mldsaSign(key.secretKey, hexToBytes(digest.slice(2)), { context: OMEGA_VAULT_CONTEXT });
  return { response: { version: 1, sessionId: offer.sessionId, publicKey: key.publicKey, possessionSignature, label }, keyHash, challengeHash, sas: pairingSas(challengeHash), fingerprint: pairingFingerprint(keyHash) };
}

export function encodePairingResponse(r: PairingResponse): Uint8Array {
  const label = checkLabel(r.label);
  if (r.publicKey.length !== MLDSA65.publicKeyBytes || r.possessionSignature.length !== MLDSA65.signatureBytes) throw new PairingError('format', 'bad key or signature length');
  return new Uint8Array([0x01, ...hexToBytes(r.sessionId.slice(2)), ...r.publicKey, ...r.possessionSignature, label.length, ...label]);
}

export function decodePairingResponse(b: Uint8Array): PairingResponse {
  const fixed = 1 + 16 + MLDSA65.publicKeyBytes + MLDSA65.signatureBytes + 1;
  if (b.length < fixed) throw new PairingError('format', 'response too short');
  if (b[0] !== 0x01) throw new PairingError('version', 'unsupported response version');
  const labelLen = b[fixed - 1]!;
  if (labelLen > 64 || b.length !== fixed + labelLen) throw new PairingError('format', 'bad label length');
  let label: string;
  try {
    label = utf8Decode(b.subarray(fixed));
  } catch {
    throw new PairingError('label', 'label is not valid UTF-8');
  }
  checkLabel(label);
  let o = 1;
  const sessionId = `0x${bytesToHex(b.subarray(o, o + 16))}` as Hex;
  o += 16;
  const publicKey = b.slice(o, o + MLDSA65.publicKeyBytes);
  o += MLDSA65.publicKeyBytes;
  const possessionSignature = b.slice(o, o + MLDSA65.signatureBytes);
  return { version: 1, sessionId, publicKey, possessionSignature, label };
}

/** Split a RESPONSE into animated-QR frames. */
export function toResponseFrames(bytes: Uint8Array): string[] {
  const n = Math.ceil(bytes.length / FRAME_CHUNK_BYTES);
  return Array.from({ length: n }, (_, i) => `omega-pairresp:v1/${i}/${n}/${toBase64Url(bytes.subarray(i * FRAME_CHUNK_BYTES, (i + 1) * FRAME_CHUNK_BYTES))}`);
}

/** Collects frames in any order (duplicates tolerated); returns the RESPONSE bytes once complete. */
export class FrameAssembler {
  private parts = new Map<number, Uint8Array>();
  private total: number | null = null;
  /** Frames received so far and the expected count (null until the first frame arrives). */
  progress(): { got: number; total: number | null } {
    return { got: this.parts.size, total: this.total };
  }
  add(frame: string): Uint8Array | null {
    const m = /^omega-pairresp:v1\/(\d{1,3})\/(\d{1,3})\/([A-Za-z0-9_-]+)$/.exec(frame.trim());
    if (!m) throw new PairingError('format', 'not a pairing response frame');
    const i = Number(m[1]);
    const n = Number(m[2]);
    if (n < 1 || n > 32 || i >= n) throw new PairingError('format', 'bad frame index');
    if (this.total !== null && this.total !== n) throw new PairingError('format', 'frame count changed');
    this.total = n;
    const chunk = fromBase64Url(m[3]!);
    if (chunk.length > FRAME_CHUNK_BYTES) throw new PairingError('format', 'frame too large');
    const prev = this.parts.get(i);
    if (prev && bytesToHex(prev) !== bytesToHex(chunk)) throw new PairingError('format', 'conflicting frame');
    this.parts.set(i, chunk);
    if (this.parts.size !== n) return null;
    const out = new Uint8Array([...Array.from({ length: n }, (_, k) => [...this.parts.get(k)!]).flat()]);
    return out;
  }
}

/** Device A's single-use session store (§5.5): used sessions are kept until expiry + 1 h. */
export class PairingSessionStore {
  private open = new Map<string, PairingOffer>();
  private used = new Map<string, bigint>();
  add(o: PairingOffer): void {
    this.open.set(o.sessionId.toLowerCase(), o);
  }
  get(sessionId: Hex, nowSeconds: bigint): PairingOffer {
    this.prune(nowSeconds);
    const id = sessionId.toLowerCase();
    if (this.used.has(id)) throw new PairingError('session_used', 'pairing session already used');
    const o = this.open.get(id);
    if (!o) throw new PairingError('unknown_session', 'unknown pairing session');
    if (nowSeconds > o.expiry) throw new PairingError('expired', 'pairing session expired');
    return o;
  }
  markUsed(sessionId: Hex): void {
    const id = sessionId.toLowerCase();
    const o = this.open.get(id);
    this.open.delete(id);
    this.used.set(id, (o?.expiry ?? 0n) + 3600n);
  }
  private prune(now: bigint): void {
    for (const [k, until] of this.used) if (until < now) this.used.delete(k);
    for (const [k, o] of this.open) if (o.expiry + 3600n < now) this.open.delete(k);
  }
}

export interface VerifiedPairing {
  offer: PairingOffer;
  newDeviceKeyHash: Hex;
  challengeHash: Hex;
  sas: string;
  /** Show next to the SAS; device B shows the same value from createPairingResponse(). */
  fingerprint: string;
  label: string;
  response: PairingResponse;
}

/** Device A, step 5: verify RESPONSE (session, possession proof) and recompute challengeHash + SAS. */
export function verifyPairingResponse(response: PairingResponse, store: PairingSessionStore, nowSeconds: bigint): VerifiedPairing {
  const offer = store.get(response.sessionId, nowSeconds);
  // VR-03: a degenerate key would pass the possession check below (anyone can sign for it); the vault refuses it.
  if (!isAcceptableMldsa65PublicKey(response.publicKey)) throw new PairingError('bad_possession', 'degenerate ML-DSA-65 public key');
  const keyHash = deviceKeyHash(response.publicKey);
  const challengeHash = pairingChallengeHash(offer, keyHash, response.label);
  const digest = possessionDigest({ chainId: offer.chainId, vault: offer.vault }, 1, keyHash, challengeHash);
  if (!mldsaVerify(response.publicKey, hexToBytes(digest.slice(2)), response.possessionSignature, OMEGA_VAULT_CONTEXT)) {
    throw new PairingError('bad_possession', 'proof of possession failed');
  }
  return { offer, newDeviceKeyHash: keyHash, challengeHash, sas: pairingSas(challengeHash), fingerprint: pairingFingerprint(keyHash), label: response.label, response };
}

/**
 * Device A, step 7 (after the user confirmed the SAS on both screens): build the ENROLL_DEVICE action and mark
 * the session used. expiry = min(session expiry, now + 15 min).
 */
export function buildEnrollAction(v: VerifiedPairing, store: PairingSessionStore, input: { approverKeyHash: Hex; nonce: bigint; nowSeconds: bigint; maxFee?: bigint; feeRecipient?: Hex }): VaultAction {
  store.get(v.offer.sessionId, input.nowSeconds); // still open and unused
  const cap = input.nowSeconds + 900n;
  const action = buildVaultAction('ENROLL_DEVICE', {
    deviceKeyHash: input.approverKeyHash,
    dataHash: v.newDeviceKeyHash,
    extra: v.challengeHash,
    nonce: input.nonce,
    expiry: v.offer.expiry < cap ? v.offer.expiry : cap,
    ...(input.maxFee !== undefined ? { maxFee: input.maxFee } : {}),
    ...(input.feeRecipient ? { feeRecipient: input.feeRecipient } : {}),
  });
  store.markUsed(v.offer.sessionId);
  return action;
}

// ---- Shared pairing sessions for the apps (web, extension, mobile) --------------------------------------------------

/**
 * The RESPONSE as copyable text: its animated-QR frames, one per line. A device without a camera shows this text and
 * the approving device pastes it; integrity comes from the SAS and fingerprint comparison, as with the QR frames.
 */
export function pairingAnswerText(frames: readonly string[]): string {
  return frames.join('\n');
}

export interface PairingAnswer {
  keyHash: Hex;
  challengeHash: Hex;
  sas: string;
  fingerprint: string;
  frames: string[];
  /** Same frames as text, one per line (pairingAnswerText). */
  text: string;
  /** The new device's OMGK v1 container (role 1, bound to the offer's chain and vault). Store it; never show it. */
  container: Uint8Array;
  publicKey: Uint8Array;
}

/**
 * Device B: generate a fresh device key from the OS CSPRNG, answer the offer with a proof of possession, and seal the key
 * into an OMGK container (bound to the offer's chain and vault) under the user's passphrase. The seed and the secret key
 * are wiped before returning; only public data and the encrypted container leave.
 */
export function createPairingAnswer(offer: PairingOffer, label: string, opts: { passphrase: string; kdf?: KdfParams; allowWeakKdf?: boolean }): PairingAnswer {
  if (!opts.allowWeakKdf && !passphraseMeetsPolicy(ROLE_DEVICE, opts.passphrase)) throw new Error('Device passphrase must be at least 10 characters.');
  const seed = randomBytes(32);
  const key = mldsaKeygen(seed);
  try {
    const r = createPairingResponse(offer, key, label);
    const frames = toResponseFrames(encodePairingResponse(r.response));
    const container = sealContainer({ seed, passphrase: opts.passphrase, role: ROLE_DEVICE, chainId: offer.chainId, vault: offer.vault, kdf: opts.kdf ?? DEVICE_KDF_DEFAULT, ...(opts.allowWeakKdf ? { allowWeakKdf: true } : {}) });
    return { keyHash: r.keyHash, challengeHash: r.challengeHash, sas: r.sas, fingerprint: r.fingerprint, frames, text: pairingAnswerText(frames), container, publicKey: key.publicKey };
  } finally {
    wipe(seed, key.secretKey);
  }
}

/**
 * Device A (the vault device): owns the single-use session store and the offer it showed. Feed it the new device's
 * frames (camera) or answer text (paste); it verifies the proof of possession. approve() builds ENROLL_DEVICE only after
 * the user confirmed the code, and uses the session up. A new start() forgets any earlier offer.
 */
export class PairingApprover {
  readonly store = new PairingSessionStore();
  private assembler = new FrameAssembler();
  offer: PairingOffer | null = null;
  verified: VerifiedPairing | null = null;
  private readonly ctx: { chainId: number; vault: `0x${string}`; approverKeyHash: `0x${string}` };
  constructor(ctx: { chainId: number; vault: `0x${string}`; approverKeyHash: `0x${string}` }) {
    this.ctx = ctx;
  }

  start(nowSeconds: bigint): { offer: PairingOffer; qr: string } {
    // Only the offer on screen can be answered: an earlier one is closed for good (kept as used until it expires).
    if (this.offer) this.store.markUsed(this.offer.sessionId);
    this.offer = createPairingOffer({ ...this.ctx, nowSeconds });
    this.store.add(this.offer);
    this.assembler = new FrameAssembler();
    this.verified = null;
    return { offer: this.offer, qr: encodePairingOffer(this.offer) };
  }

  /** Feed one scanned frame. Returns the verified pairing once all frames arrived and the PoP checks out. */
  addFrame(frame: string, nowSeconds: bigint): VerifiedPairing | null {
    const bytes = this.assembler.add(frame);
    if (!bytes) return null;
    this.verified = verifyPairingResponse(decodePairingResponse(bytes), this.store, nowSeconds);
    return this.verified;
  }

  /** Feed pasted answer text (frames separated by whitespace). Refuses text that is not complete. */
  addText(text: string, nowSeconds: bigint): VerifiedPairing {
    const frames = text.split(/\s+/).filter(Boolean);
    if (!frames.length) throw new PairingError('format', 'no answer text');
    this.assembler = new FrameAssembler();
    let v: VerifiedPairing | null = null;
    for (const f of frames) v = this.addFrame(f, nowSeconds);
    if (!v) throw new PairingError('format', 'the answer is incomplete: copy all of it');
    return v;
  }

  /**
   * Only after the user confirmed the SAS matches on BOTH screens. When `typedCode` is given (the 6 digits the user
   * read off the new device), it must equal the SAS computed here; spaces are ignored.
   */
  approve(input: { sasConfirmed: boolean; nonce: bigint; nowSeconds: bigint; typedCode?: string; maxFee?: bigint; feeRecipient?: Hex }): VaultAction {
    if (!this.verified) throw new PairingError('unknown_session', 'nothing to approve');
    if (!input.sasConfirmed) throw new PairingError('bad_possession', 'confirm that both screens show the same code first');
    if (input.typedCode !== undefined && input.typedCode.replace(/\s/g, '') !== this.verified.sas.replace(/\s/g, '')) {
      throw new PairingError('bad_possession', 'the code you typed is not the code computed here: do not approve');
    }
    return buildEnrollAction(this.verified, this.store, { approverKeyHash: this.ctx.approverKeyHash, nonce: input.nonce, nowSeconds: input.nowSeconds, ...(input.maxFee !== undefined ? { maxFee: input.maxFee } : {}), ...(input.feeRecipient ? { feeRecipient: input.feeRecipient } : {}) });
  }

  /** Frames accepted so far (only frames that passed format checks count). */
  progress(): { got: number; total: number } {
    const p = this.assembler.progress();
    return { got: p.got, total: p.total ?? 0 };
  }

  secondsLeft(nowSeconds: bigint): number {
    return this.offer ? Math.max(0, Number(this.offer.expiry - nowSeconds)) : 0;
  }
}
