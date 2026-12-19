/**
 * Vault backup words in the worker: one phrase for wallet and vault (24 words, no recovery file), as in the web app.
 *
 * The recovery key is NOT made here: it is @omega/crypto phraseVault.ts (BIP-39 seed, HKDF with the OMEGA salt and the
 * chain id, ML-DSA-65), the same code and the same pinned key hash as the web app. This module only decides where the
 * words come from and keeps them inside the worker:
 *
 *  - 'wallet': the built-in wallet's own 24 words (needs the wallet unlocked; a 12-word or private-key wallet is refused);
 *  - 'pending': 24 new words made here by `create()`. They leave the worker once, to be shown for writing down, and
 *    are kept wrapped in storage.session until used. Signing with them needs three of them typed back first (`check`);
 *  - typed words (recovery on a new browser): sent in by the page that asked for them, used once, never stored.
 *
 * Only public data comes back from the signing methods: public key, signature, key hash. The derived secret key and
 * the BIP-39 seed are wiped by phraseVault.ts. A recovery request is signed only for THIS browser's device key.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  RecoveryError,
  fromBase64Url,
  isVaultPhrase,
  randomBytes,
  recoveryKeyFromPhrase,
  signPossessionWithPhrase,
  signRecoveryWithPhrase,
  toBase64Url,
  wipe,
  type RecoveryRequest,
} from '@omega/crypto';
import { newMnemonic, normalizeMnemonic } from '@omega/crypto/hdwallet';
import { bytesToHex } from 'viem';
import { MessageError } from './messages.ts';
import { KEYS, PendingWordsSchema, type PendingWordsRecord, type TypedStore } from './store.ts';

/** New words not used within this time are forgotten (write them down, check three, sign: well under 30 minutes). */
export const PENDING_WORDS_TTL_MS = 30 * 60_000;
const AD = new TextEncoder().encode('OMEGA/EXT/PENDING-WORDS/v1');

export type WordsSource = 'wallet' | 'pending' | { words: string };
type Domain = { chainId: number; vault: `0x${string}` };

export interface VaultWordsDeps {
  session: TypedStore;
  now(): number;
  /** The built-in wallet's phrase, inside the worker (WalletStore.withPhrase). */
  walletPhrase<T>(fn: (mnemonic: string) => T): Promise<T>;
  /** This browser's device key hash, if there is one. */
  deviceKeyHash(): Promise<string | undefined>;
}

const NOT_24 = 'Your wallet was made with 12 words, or from a private key. A vault needs 24 words, so make new backup words for it.';

function cryptoError(e: unknown): MessageError {
  if (e instanceof MessageError) return e;
  if (e instanceof RecoveryError && e.code === 'wrong_kit') return new MessageError('invalid_payload', 'These words are not the backup words of this vault. Check them, or use the newest ones.');
  if (e instanceof RecoveryError) return new MessageError('invalid_payload', /24-word/.test(e.message) ? 'Type the 24 words, in order, with a space between them.' : e.message);
  return new MessageError('internal', 'could not use the backup words');
}

export class VaultWords {
  constructor(private readonly d: VaultWordsDeps) {}

  /** 24 new words. Returned once for writing down; kept wrapped in storage.session until used. Replaces older pending words. */
  async create(): Promise<string[]> {
    const phrase = newMnemonic(24);
    const key = randomBytes(32);
    const nonce = randomBytes(24);
    const pt = new TextEncoder().encode(phrase);
    try {
      const rec: PendingWordsRecord = { sessionKey: toBase64Url(key), nonce: toBase64Url(nonce), wrapped: toBase64Url(xchacha20poly1305(key, nonce, AD).encrypt(pt)), createdAt: this.d.now(), verified: false };
      await this.d.session.write(KEYS.pendingWords, PendingWordsSchema, rec);
    } finally {
      wipe(key, pt);
    }
    return phrase.split(' ');
  }

  async clear(): Promise<void> {
    await this.d.session.remove(KEYS.pendingWords);
  }

  private async pending(): Promise<{ rec: PendingWordsRecord; phrase: string } | undefined> {
    const rec = await this.d.session.read(KEYS.pendingWords, PendingWordsSchema);
    if (!rec) return undefined;
    const t = this.d.now();
    if (t - rec.createdAt >= PENDING_WORDS_TTL_MS || t < rec.createdAt) {
      await this.clear();
      return undefined;
    }
    const key = fromBase64Url(rec.sessionKey);
    let pt: Uint8Array | undefined;
    try {
      pt = xchacha20poly1305(key, fromBase64Url(rec.nonce), AD).decrypt(fromBase64Url(rec.wrapped));
      return { rec, phrase: new TextDecoder().decode(pt) };
    } catch {
      await this.clear();
      return undefined;
    } finally {
      wipe(key, pt);
    }
  }

  /** Three different positions, compared here (the page never holds the answer key). Marks the words checked. */
  async check(answers: { index: number; word: string }[]): Promise<boolean> {
    if (new Set(answers.map((a) => a.index)).size !== answers.length) throw new MessageError('invalid_payload', 'pick three different positions');
    const p = await this.pending();
    if (!p) throw new MessageError('expired', 'The new words were forgotten (too long ago, or Omega was locked). Make new ones.');
    const words = p.phrase.split(' ');
    let diff = 0;
    for (const a of answers) {
      const want = words[a.index];
      if (want === undefined) return false;
      diff |= a.word.normalize('NFKD').trim().toLowerCase() === want ? 0 : 1;
    }
    if (diff !== 0) return false;
    await this.d.session.write(KEYS.pendingWords, PendingWordsSchema, { ...p.rec, verified: true });
    return true;
  }

  /** Run `fn` with the phrase of a source. Pending words must have been checked first. */
  private async withPhrase<T>(src: WordsSource, fn: (phrase: string) => T): Promise<T> {
    const guard = (phrase: string) => {
      try {
        return fn(phrase);
      } catch (e) {
        throw cryptoError(e);
      }
    };
    if (src === 'wallet') {
      return this.d.walletPhrase((m) => {
        if (!isVaultPhrase(m)) throw new MessageError('conflict', NOT_24);
        return guard(m);
      });
    }
    if (src === 'pending') {
      const p = await this.pending();
      if (!p) throw new MessageError('expired', 'The new words were forgotten (too long ago, or Omega was locked). Make new ones.');
      if (!p.rec.verified) throw new MessageError('invalid_payload', 'Type three of the new words back first.');
      return guard(p.phrase);
    }
    const typed = normalizeMnemonic(src.words);
    if (!isVaultPhrase(typed)) throw new MessageError('invalid_payload', 'Type the 24 words, in order, with a space between them.');
    return guard(typed);
  }

  /** Public key hash of the recovery key the words make on a chain (to find a vault, or show what will be set). */
  async recoveryKey(chainId: number, src: WordsSource): Promise<{ keyHash: `0x${string}` }> {
    return this.withPhrase(src, (m) => ({ keyHash: recoveryKeyFromPhrase(m, chainId).keyHash.toLowerCase() as `0x${string}` }));
  }

  /** Proof of possession, role RECOVERY (createVault, ROTATE_RECOVERY), bound to the vault and the challenge. */
  async signPossession(domain: Domain, challengeHash: `0x${string}`, src: 'wallet' | 'pending'): Promise<{ publicKey: `0x${string}`; signature: `0x${string}`; keyHash: `0x${string}` }> {
    return this.withPhrase(src, (m) => {
      const r = signPossessionWithPhrase(m, domain, challengeHash);
      return { publicKey: bytesToHex(r.publicKey), signature: bytesToHex(r.signature), keyHash: r.keyHash.toLowerCase() as `0x${string}` };
    });
  }

  /**
   * Recovery request (OmegaVaultRecovery) signed with the words: names THIS browser's device key as the new device and
   * must match the vault's current recovery key. The request is valid for at most an hour (as the contract requires).
   */
  async signRecovery(domain: Domain, recoveryKeyHash: `0x${string}`, request: RecoveryRequest, src: 'wallet' | { words: string }): Promise<{ publicKey: `0x${string}`; signature: `0x${string}`; keyHash: `0x${string}`; digest: `0x${string}` }> {
    const mine = await this.d.deviceKeyHash();
    if (!mine) throw new MessageError('not_found', 'no device key on this device');
    if (request.newDeviceKeyHash.toLowerCase() !== mine.toLowerCase()) throw new MessageError('invalid_payload', 'a recovery from this browser can only name this browser’s device key');
    if (request.expiry > BigInt(Math.floor(this.d.now() / 1000)) + 7_200n) throw new MessageError('invalid_payload', 'the recovery request lasts too long');
    return this.withPhrase(src, (m) => {
      const r = signRecoveryWithPhrase(m, domain, recoveryKeyHash, request);
      return { publicKey: bytesToHex(r.publicKey), signature: bytesToHex(r.signature), keyHash: r.keyHash.toLowerCase() as `0x${string}`, digest: r.digest };
    });
  }
}
