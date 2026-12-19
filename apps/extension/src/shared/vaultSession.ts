/**
 * Device key + lock state machine (docs/key-lifecycle.md §2–§4).
 *
 *   NO_KEY ──create──▶ LOCKED ──unlock(passphrase)──▶ UNLOCKED ──lock | idle | absolute timeout──▶ LOCKED
 *                        ▲                                                                        │
 *                        └──────────────────────── wipe (backup warning + typed confirm) ◀────────┘ (→ NO_KEY)
 *
 * - storage.local holds only the OMGK container (Argon2id 64 MiB, XChaCha20-Poly1305, header as AAD).
 * - Unlock opens the container, then re-wraps the seed under a fresh random session key; both live only in
 *   storage.session (memory-backed, TRUSTED_CONTEXTS, cleared on browser exit). This lets the worker be suspended
 *   without forcing a re-unlock while keeping the passphrase-derived key out of memory. It is NOT a hardware
 *   enclave: a process-memory attacker on an unlocked browser can read it.
 * - Auto-lock: alarm at min(lastActivity + idle, unlockedAt + absolute). The alarm handler re-checks the clock.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  ContainerError,
  DEVICE_KDF_DEFAULT,
  PairingError,
  createPairingResponse,
  encodePairingResponse,
  pairingAnswerText,
  parsePairingOffer,
  toResponseFrames,
  OMGK_TOTAL_LEN,
  ROLE_DEVICE,
  fromBase64Url,
  kdfMeetsPolicy,
  keyHashOfSeed,
  mldsaKeygen,
  openContainer,
  randomBytes,
  sealContainer,
  signVaultDigest,
  toBase64Url,
  upgradeContainer,
  parseContainerHeader,
  verifyVaultDigest,
  possessionDigest,
  deviceKeyHash,
  validateVaultAction,
  vaultAuthDigest,
  wipe,
  type KdfParams,
  type VaultAction,
} from '@omega/crypto';
import { bytesToHex, hexToBytes } from 'viem';
import type { AlarmsApi } from '../platform/ext.ts';
import { ABSOLUTE_LOCK_MS_MAX, ALARM_AUTOLOCK, WIPE_CONFIRM_TEXT } from './constants.ts';
import { MessageError } from './messages.ts';
import { KEYS, SessionSchema, VaultRecordSchema, type SessionRecord, type TypedStore, type VaultRecord } from './store.ts';

export type LockState = 'no_key' | 'locked' | 'unlocked';

export interface VaultSessionDeps {
  local: TypedStore;
  session: TypedStore;
  alarms: AlarmsApi;
  now(): number;
  /** Tests may lower the KDF; production always uses DEVICE_KDF_DEFAULT. */
  kdf?: KdfParams;
  allowWeakKdf?: boolean;
}

const AD = new TextEncoder().encode('OMEGA/EXT/SESSION/v1');
export const WEAK_KDF_TEXT = 'This device key was encrypted with older settings that are below the current minimum, so it is not opened. Re-encrypt it with current settings (same passphrase, same key), then unlock.';

/** Backwards clock steps larger than this lock the session (NTP slews are far smaller). */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 5_000;

/**
 * Idle or absolute timeout reached, or the wall clock moved backwards past the session's own timestamps. Without the
 * rollback rule a clock set back by a day keeps an unlocked key alive for that day (red team EXT-03).
 */
export function sessionExpired(s: Pick<SessionRecord, 'lastActivity' | 'unlockedAt' | 'idleMs' | 'absoluteMs'>, t: number): boolean {
  if (t + CLOCK_ROLLBACK_TOLERANCE_MS < s.lastActivity || t + CLOCK_ROLLBACK_TOLERANCE_MS < s.unlockedAt) return true;
  return t - s.lastActivity >= s.idleMs || t - s.unlockedAt >= s.absoluteMs;
}

const kdfText = (k: KdfParams) => (k.kind === 'argon2id' ? `argon2id m=${k.mKiB}KiB t=${k.t} p=${k.p}` : `scrypt logN=${k.log2N} r=${k.r} p=${k.p}`);

export class VaultSession {
  constructor(private readonly d: VaultSessionDeps) {}

  async record(): Promise<VaultRecord | undefined> {
    return this.d.local.read(KEYS.vault, VaultRecordSchema);
  }

  async state(): Promise<LockState> {
    if (!(await this.record())) return 'no_key';
    const s = await this.liveSession();
    return s ? 'unlocked' : 'locked';
  }

  /** Session if present and not timed out (a timed-out session is removed here as well as by the alarm). */
  async liveSession(): Promise<SessionRecord | undefined> {
    const s = await this.d.session.read(KEYS.session, SessionSchema);
    if (!s) return undefined;
    if (sessionExpired(s, this.d.now())) {
      await this.lock('timeout');
      return undefined;
    }
    return s;
  }

  /** Create a device key on this device. Never automatic: called only from an explicit user action. */
  async create(passphrase: string, label: string, chainId: number): Promise<VaultRecord> {
    // Check the raw slot, not the parsed record: an unreadable record (older schema, bit rot) must never be replaced
    // by a new key, which would destroy the only copy of the old one (red team EXT-02).
    if (await this.d.local.hasRaw(KEYS.vault)) throw new MessageError('conflict', 'a device key record already exists on this device; it was not replaced');
    const seed = randomBytes(32);
    try {
      const kdf = this.d.kdf ?? DEVICE_KDF_DEFAULT;
      const bytes = sealContainer({ seed, passphrase, role: ROLE_DEVICE, chainId, kdf, ...(this.d.allowWeakKdf ? { allowWeakKdf: true } : {}) });
      // Self-test (§2.5): sign a random digest and verify it, then discard.
      const kp = mldsaKeygen(seed);
      const digest = randomBytes(32);
      const ok = verifyVaultDigest(kp.publicKey, digest, signVaultDigest(kp.secretKey, digest));
      wipe(kp.secretKey);
      if (!ok) throw new MessageError('internal', 'device key self-test failed');
      const rec: VaultRecord = {
        container: toBase64Url(bytes),
        keyHash: keyHashOfSeed(seed),
        label,
        chainId,
        createdAt: this.d.now(),
        kdf: kdfText(kdf),
      };
      await this.d.local.write(KEYS.vault, VaultRecordSchema, rec);
      return rec;
    } finally {
      wipe(seed);
    }
  }

  /**
   * The re-encrypt path for a below-policy container: same seed, role, chain and key hash under the current KDF
   * (DEVICE_KDF_DEFAULT, or the configured one when it meets policy). The new blob replaces the old one in one write.
   */
  async reencrypt(passphrase: string): Promise<{ upgraded: boolean; kdf: string }> {
    const rec = await this.record();
    if (!rec) throw new MessageError('not_found', 'no device key on this device');
    const bytes = fromBase64Url(rec.container);
    const target = this.d.kdf && kdfMeetsPolicy(ROLE_DEVICE, this.d.kdf) ? this.d.kdf : DEVICE_KDF_DEFAULT;
    let out: { container: Uint8Array; upgraded: boolean };
    try {
      out = upgradeContainer(bytes, passphrase, { ...(kdfMeetsPolicy(ROLE_DEVICE, parseContainerHeader(bytes).kdf) ? {} : { kdf: target }) });
    } catch (e) {
      if (e instanceof ContainerError && e.code === 'decrypt_failed') throw new MessageError('bad_passphrase', 'wrong passphrase');
      throw new MessageError('internal', 'could not re-encrypt the device key container');
    }
    if (!out.upgraded) return { upgraded: false, kdf: rec.kdf };
    const h = parseContainerHeader(out.container);
    if (h.keyHash !== rec.keyHash) throw new MessageError('internal', 're-encrypted key does not match');
    const next: VaultRecord = { ...rec, container: toBase64Url(out.container), kdf: kdfText(h.kdf) };
    await this.d.local.write(KEYS.vault, VaultRecordSchema, next);
    return { upgraded: true, kdf: next.kdf };
  }

  async unlock(passphrase: string, idleMs: number): Promise<SessionRecord> {
    const rec = await this.record();
    if (!rec) throw new MessageError('not_found', 'no device key on this device');
    const bytes = fromBase64Url(rec.container);
    if (bytes.length !== OMGK_TOTAL_LEN) throw new MessageError('internal', 'stored container has the wrong length');
    let seed: Uint8Array;
    try {
      seed = openContainer(bytes, passphrase, { role: ROLE_DEVICE, keyHash: rec.keyHash as `0x${string}`, ...(this.d.allowWeakKdf ? { allowBelowPolicy: true } : {}) }).seed;
    } catch (e) {
      if (e instanceof ContainerError && e.code === 'decrypt_failed') throw new MessageError('bad_passphrase', 'wrong passphrase');
      if (e instanceof ContainerError && e.code === 'weak_params') throw new MessageError('weak_kdf', WEAK_KDF_TEXT);
      throw new MessageError('internal', 'could not open the device key container');
    }
    const sessionKey = randomBytes(32);
    const nonce = randomBytes(24);
    try {
      const wrapped = xchacha20poly1305(sessionKey, nonce, AD).encrypt(seed);
      const t = this.d.now();
      const s: SessionRecord = {
        keyHash: rec.keyHash,
        sessionKey: toBase64Url(sessionKey),
        nonce: toBase64Url(nonce),
        wrapped: toBase64Url(wrapped),
        unlockedAt: t,
        lastActivity: t,
        idleMs: Math.min(idleMs, ABSOLUTE_LOCK_MS_MAX),
        absoluteMs: ABSOLUTE_LOCK_MS_MAX,
      };
      await this.d.session.write(KEYS.session, SessionSchema, s);
      await this.schedule(s);
      return s;
    } finally {
      wipe(seed, sessionKey);
    }
  }

  async touch(): Promise<void> {
    const s = await this.liveSession();
    if (!s) return;
    const next = { ...s, lastActivity: this.d.now() };
    await this.d.session.write(KEYS.session, SessionSchema, next);
    await this.schedule(next);
  }

  private async schedule(s: SessionRecord) {
    const when = Math.min(s.lastActivity + s.idleMs, s.unlockedAt + s.absoluteMs);
    await this.d.alarms.create(ALARM_AUTOLOCK, { when });
  }

  async lock(_reason: 'user' | 'timeout' | 'startup' | 'wipe' = 'user'): Promise<void> {
    await this.d.session.remove(KEYS.session);
    await this.d.alarms.clear(ALARM_AUTOLOCK);
  }

  /** Alarm handler: lock if the session has timed out, else re-arm. */
  async onAlarm(): Promise<'locked' | 'rearmed' | 'none'> {
    const s = await this.d.session.read(KEYS.session, SessionSchema);
    if (!s) return 'none';
    if (sessionExpired(s, this.d.now())) {
      await this.lock('timeout');
      return 'locked';
    }
    await this.schedule(s);
    return 'rearmed';
  }

  /** Run `fn` with the device seed. Requires an unlocked, live session. The seed is wiped afterwards. */
  async withSeed<T>(fn: (seed: Uint8Array) => T): Promise<T> {
    const s = await this.liveSession();
    if (!s) throw new MessageError('locked', 'device key is locked');
    const key = fromBase64Url(s.sessionKey);
    let seed: Uint8Array | undefined;
    try {
      seed = xchacha20poly1305(key, fromBase64Url(s.nonce), AD).decrypt(fromBase64Url(s.wrapped));
      return fn(seed);
    } finally {
      wipe(key, seed);
    }
  }

  /** Local self-test: sign a random digest with the unlocked key and verify it. Nothing is sent anywhere. */
  async selfTest(): Promise<{ ok: boolean; keyHash: string }> {
    const rec = await this.record();
    return this.withSeed((seed) => {
      const kp = mldsaKeygen(seed);
      try {
        const digest = randomBytes(32);
        const ok = verifyVaultDigest(kp.publicKey, digest, signVaultDigest(kp.secretKey, digest));
        return { ok, keyHash: rec?.keyHash ?? '' };
      } finally {
        wipe(kp.secretKey);
      }
    });
  }

  /**
   * QR pairing, device B (docs/key-lifecycle.md §5): parse another device's offer strictly and answer it with THIS
   * device's existing key: public key + proof of possession bound to the offer's challengeHash. Only public data is
   * returned; the secret key is derived inside withSeed and wiped here, the seed by withSeed. Signs nothing on chain.
   */
  async pairAnswer(offerUri: string, label: string, supportedChainIds: readonly number[]): Promise<PairAnswer> {
    const rec = await this.record();
    if (!rec) throw new MessageError('not_found', 'no device key on this device');
    // Parse before touching the key: a bad, foreign-chain or expired code never opens the seed.
    const offer = parseOffer(offerUri, supportedChainIds, BigInt(Math.floor(this.d.now() / 1000)));
    return this.withSeed((seed) => {
      const kp = mldsaKeygen(seed);
      try {
        let r: ReturnType<typeof createPairingResponse>;
        let frames: string[];
        try {
          r = createPairingResponse(offer, kp, label);
          frames = toResponseFrames(encodePairingResponse(r.response));
        } catch (e) {
          throw pairingToMessage(e);
        }
        if (r.keyHash.toLowerCase() !== rec.keyHash.toLowerCase()) throw new MessageError('internal', 'unlocked key does not match the stored device key');
        return { sas: r.sas, fingerprint: r.fingerprint, keyHash: r.keyHash, frames, text: pairingAnswerText(frames), vault: offer.vault, chainId: offer.chainId, expiry: Number(offer.expiry) };
      } finally {
        wipe(kp.secretKey);
      }
    });
  }

  /**
   * Device authorization of a vault action (docs/key-lifecycle.md §6.1). The extension page that asks has shown the
   * decoded action first; here the action is validated again (field rules per action type), bound to THIS device key,
   * signed over the vault's EIP-712-style digest (chain id + vault address in the domain) and verified locally before
   * anything is returned. Only the public key and the signature leave; the secret key is wiped.
   */
  async signAction(domain: { chainId: number; vault: `0x${string}` }, action: VaultAction): Promise<{ publicKey: `0x${string}`; signature: `0x${string}`; digest: `0x${string}`; keyHash: `0x${string}` }> {
    const rec = await this.record();
    if (!rec) throw new MessageError('not_found', 'no device key on this device');
    if (action.deviceKeyHash.toLowerCase() !== rec.keyHash.toLowerCase()) throw new MessageError('invalid_payload', 'this action names another device key');
    try {
      validateVaultAction(action);
    } catch (e) {
      throw new MessageError('invalid_payload', (e as Error).message);
    }
    const digest = vaultAuthDigest(domain, action);
    return this.withSeed((seed) => {
      const kp = mldsaKeygen(seed);
      try {
        const d = hexToBytes(digest);
        const sig = signVaultDigest(kp.secretKey, d);
        if (!verifyVaultDigest(kp.publicKey, d, sig)) throw new MessageError('internal', 'local verification of the signature failed');
        if (deviceKeyHash(kp.publicKey).toLowerCase() !== rec.keyHash.toLowerCase()) throw new MessageError('internal', 'unlocked key does not match the stored device key');
        return { publicKey: bytesToHex(kp.publicKey), signature: bytesToHex(sig), digest, keyHash: rec.keyHash as `0x${string}` };
      } finally {
        wipe(kp.secretKey);
      }
    });
  }

  /** Proof that this device holds its key (role DEVICE), bound to a vault and a challenge (§6.2): vault creation, recovery. */
  async signPossession(domain: { chainId: number; vault: `0x${string}` }, challengeHash: `0x${string}`): Promise<{ publicKey: `0x${string}`; signature: `0x${string}`; keyHash: `0x${string}` }> {
    const rec = await this.record();
    if (!rec) throw new MessageError('not_found', 'no device key on this device');
    const digest = possessionDigest(domain, 1, rec.keyHash as `0x${string}`, challengeHash);
    return this.withSeed((seed) => {
      const kp = mldsaKeygen(seed);
      try {
        const d = hexToBytes(digest);
        const sig = signVaultDigest(kp.secretKey, d);
        if (!verifyVaultDigest(kp.publicKey, d, sig)) throw new MessageError('internal', 'local verification of the signature failed');
        if (deviceKeyHash(kp.publicKey).toLowerCase() !== rec.keyHash.toLowerCase()) throw new MessageError('internal', 'unlocked key does not match the stored device key');
        return { publicKey: bytesToHex(kp.publicKey), signature: bytesToHex(sig), keyHash: rec.keyHash as `0x${string}` };
      } finally {
        wipe(kp.secretKey);
      }
    });
  }

  /** Destructive. Requires the typed phrase and an explicit backup acknowledgement (checked by the schema too). */
  async wipe(confirmText: string, backupAcknowledged: boolean): Promise<void> {
    if (!backupAcknowledged) throw new MessageError('invalid_payload', 'backup warning not acknowledged');
    if (confirmText !== WIPE_CONFIRM_TEXT) throw new MessageError('invalid_payload', `type "${WIPE_CONFIRM_TEXT}" to confirm`);
    await this.lock('wipe');
    await this.d.local.remove(KEYS.vault);
  }
}

/** Public answer to a pairing offer (vault.pairAnswer). No secret material. */
export interface PairAnswer {
  /** 6-digit code, "123 456". */
  sas: string;
  fingerprint: string;
  keyHash: `0x${string}`;
  /** Animated-QR frames `omega-pairresp:v1/i/n/…`. */
  frames: string[];
  /** The same frames, one per line (copy/paste). */
  text: string;
  vault: `0x${string}`;
  chainId: number;
  /** Offer expiry, unix seconds. */
  expiry: number;
}

const PAIRING_TEXT: Record<PairingError['code'], string> = {
  format: 'This is not an Omega linking code. Copy the whole code from your other device.',
  version: 'This linking code is from a newer or older Omega version. Update Omega on both devices.',
  unsupported_chain: 'This linking code is for a network this extension does not support.',
  expired: 'This linking code has expired. Make a new one on your other device.',
  too_far_future: "This linking code's time is wrong. Check the clock on both devices and make a new code.",
  unknown_session: 'Unknown linking session.',
  session_used: 'This linking session was already used.',
  bad_possession: 'The proof for this key did not check out.',
  label: 'Use a plain device name: letters, digits and single spaces, no hidden characters (64 bytes at most).',
};

function pairingToMessage(e: unknown): MessageError {
  if (e instanceof MessageError) return e;
  if (e instanceof PairingError) return new MessageError(e.code === 'expired' ? 'expired' : 'invalid_payload', `${PAIRING_TEXT[e.code]} (${e.code})`);
  return new MessageError('internal', 'could not answer the linking code');
}

function parseOffer(uri: string, supportedChainIds: readonly number[], nowSeconds: bigint) {
  try {
    return parsePairingOffer(uri, { supportedChainIds, nowSeconds });
  } catch (e) {
    throw pairingToMessage(e);
  }
}
