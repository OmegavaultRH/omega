/**
 * Timelocked vault recovery — docs/key-lifecycle.md §6.3 and §8.
 *
 *   1. On a new device: a fresh device key (its own CSPRNG draw) proves possession over a random challengeHash.
 *   2. The recovery kit (OMGK role 2) signs OmegaVaultRecovery(recoveryKeyHash, newDeviceKeyHash, challengeHash,
 *      recoveryNonce, expiry) for this chain and vault.
 *   3. Anyone submits initiateRecovery(request, KeyProof{pkRecovery, sig}, KeyProof{pkNewDevice, popSig}).
 *   4. During `recoveryDelay`, any active device can cancel (CANCEL_RECOVERY, dataHash = pending newDeviceKeyHash).
 *   5. After the delay anyone calls finalizeRecovery(): every older device becomes inactive, the new one is active.
 *
 * The recovery key is opened only inside signRecoveryRequest and wiped before it returns.
 */
import { hexToBytes } from '@noble/hashes/utils.js';
import { buildVaultAction, recoveryDigest, type RecoveryRequest, type VaultAction, type VaultDomain } from './authPayload.ts';
import { openContainer, ROLE_RECOVERY } from './container.ts';
import { isAcceptableMldsa65PublicKey, mldsaKeygen, signVaultDigest, verifyVaultDigest } from './mldsa.ts';
import { randomHex, wipe } from './random.ts';

/** Default lifetime of a recovery request signature (the contract checks block.timestamp ≤ expiry). */
export const RECOVERY_REQUEST_TTL_SECONDS = 900n;

export class RecoveryError extends Error {
  readonly code: 'wrong_kit' | 'pending' | 'not_pending' | 'not_ready' | 'bad_input';
  constructor(code: RecoveryError['code'], message: string) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

const B32 = /^0x[0-9a-fA-F]{64}$/;

/** A new recovery request. challengeHash is fresh randomness unless given (tests). */
export function buildRecoveryRequest(i: { newDeviceKeyHash: `0x${string}`; recoveryNonce: bigint; nowSeconds: bigint; ttlSeconds?: bigint; challengeHash?: `0x${string}` }): RecoveryRequest {
  if (!B32.test(i.newDeviceKeyHash) || /^0x0{64}$/.test(i.newDeviceKeyHash)) throw new RecoveryError('bad_input', 'new device key hash is required');
  if (i.recoveryNonce < 0n) throw new RecoveryError('bad_input', 'recovery nonce must not be negative');
  const ttl = i.ttlSeconds ?? RECOVERY_REQUEST_TTL_SECONDS;
  if (ttl <= 0n || ttl > 3600n) throw new RecoveryError('bad_input', 'recovery request lifetime must be between 1 s and 1 h');
  const challengeHash = (i.challengeHash ?? randomHex(32)).toLowerCase() as `0x${string}`;
  if (!B32.test(challengeHash) || /^0x0{64}$/.test(challengeHash)) throw new RecoveryError('bad_input', 'challenge hash must be a non-zero bytes32');
  return { newDeviceKeyHash: i.newDeviceKeyHash.toLowerCase() as `0x${string}`, challengeHash, recoveryNonce: i.recoveryNonce, expiry: i.nowSeconds + ttl };
}

export interface RecoverySignature {
  publicKey: Uint8Array;
  signature: Uint8Array;
  keyHash: `0x${string}`;
  digest: `0x${string}`;
}

/**
 * Opens the recovery kit, checks that it is the vault's registered recovery key (`expectedRecoveryKeyHash`, read on chain
 * by the caller), signs the OmegaVaultRecovery digest and verifies the signature locally. The seed and secret key are
 * wiped before returning. Throws RecoveryError('wrong_kit') when the kit belongs to another vault.
 */
export function signRecoveryRequest(kit: Uint8Array, passphrase: string, domain: VaultDomain, expectedRecoveryKeyHash: `0x${string}`, request: RecoveryRequest): RecoverySignature {
  const { seed, header } = openContainer(kit, passphrase, { role: ROLE_RECOVERY });
  let sk: Uint8Array | undefined;
  try {
    if (header.keyHash.toLowerCase() !== expectedRecoveryKeyHash.toLowerCase()) throw new RecoveryError('wrong_kit', 'this recovery kit is not the recovery key of this vault');
    if (request.newDeviceKeyHash.toLowerCase() === header.keyHash.toLowerCase()) throw new RecoveryError('bad_input', 'the new device key must differ from the recovery key');
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    if (!isAcceptableMldsa65PublicKey(kp.publicKey)) throw new RecoveryError('wrong_kit', 'degenerate recovery key');
    const digest = recoveryDigest(domain, header.keyHash, request);
    const d = hexToBytes(digest.slice(2));
    const signature = signVaultDigest(sk, d);
    if (!verifyVaultDigest(kp.publicKey, d, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash: header.keyHash, digest };
  } finally {
    wipe(seed, sk);
  }
}

/** CANCEL_RECOVERY, signed by any active device during the delay. dataHash = the pending new device key hash. */
export function buildCancelRecoveryAction(i: { deviceKeyHash: `0x${string}`; pendingNewDeviceKeyHash: `0x${string}`; nonce: bigint; expiry: bigint; maxFee?: bigint; feeRecipient?: `0x${string}` }): VaultAction {
  if (!B32.test(i.pendingNewDeviceKeyHash) || /^0x0{64}$/.test(i.pendingNewDeviceKeyHash)) throw new RecoveryError('not_pending', 'no pending recovery to cancel');
  return buildVaultAction('CANCEL_RECOVERY', { deviceKeyHash: i.deviceKeyHash, dataHash: i.pendingNewDeviceKeyHash.toLowerCase() as `0x${string}`, nonce: i.nonce, expiry: i.expiry, ...(i.maxFee !== undefined ? { maxFee: i.maxFee } : {}), ...(i.feeRecipient ? { feeRecipient: i.feeRecipient } : {}) });
}

export type RecoveryPhase =
  | { kind: 'none' }
  /** Waiting out the delay: `secondsLeft` > 0. Any active device may cancel. */
  | { kind: 'waiting'; newDeviceKeyHash: `0x${string}`; executeAfter: bigint; secondsLeft: bigint }
  /** Delay over: anyone may finalize; until then an active device can still cancel. */
  | { kind: 'ready'; newDeviceKeyHash: `0x${string}`; executeAfter: bigint };

/** Where a vault's recovery stands, from `pendingRecovery()` and the chain's current time (block timestamp). */
export function recoveryPhase(pending: { newDeviceKeyHash: `0x${string}`; executeAfter: bigint }, chainNowSeconds: bigint): RecoveryPhase {
  if (pending.executeAfter === 0n) return { kind: 'none' };
  const k = pending.newDeviceKeyHash.toLowerCase() as `0x${string}`;
  if (chainNowSeconds < pending.executeAfter) return { kind: 'waiting', newDeviceKeyHash: k, executeAfter: pending.executeAfter, secondsLeft: pending.executeAfter - chainNowSeconds };
  return { kind: 'ready', newDeviceKeyHash: k, executeAfter: pending.executeAfter };
}

/** "2 d 03 h 04 m" style countdown for a number of seconds (≥ 0). */
export function formatRecoveryCountdown(seconds: bigint): string {
  const s = seconds < 0n ? 0n : seconds;
  const d = s / 86_400n;
  const h = (s % 86_400n) / 3_600n;
  const m = (s % 3_600n) / 60n;
  const sec = s % 60n;
  const p = (x: bigint) => x.toString().padStart(2, '0');
  return d > 0n ? `${d} d ${p(h)} h ${p(m)} m` : h > 0n ? `${h} h ${p(m)} m ${p(sec)} s` : `${m} m ${p(sec)} s`;
}
