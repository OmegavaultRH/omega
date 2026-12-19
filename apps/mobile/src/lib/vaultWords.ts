/**
 * Vault backup words on the phone: one phrase for wallet and vault (24 words, no recovery file), as in the web app and
 * the extension (apps/extension/src/shared/vaultWords.ts). PURE: no React Native imports, so it is unit-tested in Node.
 *
 * The recovery key is NOT made here: it is @omega/crypto phraseVault.ts (BIP-39 seed, HKDF with the OMEGA salt and the
 * chain id, ML-DSA-65), the same code and the same pinned key hash as the web app and the extension. This module only
 * decides where the words come from and how long they are kept:
 *
 *  - wallet: the built-in wallet's own 24 words. They are decrypted from secure storage for one call (wallet password or
 *    Face ID / fingerprint) and dropped. A 12-word or private-key wallet is refused;
 *  - pending: 24 new words made by `create()`. They are returned once, to be shown for writing down, and kept in memory
 *    only (never written to storage), as bytes that are wiped on `clear()`, after 30 minutes, or when the app locks.
 *    Signing with them needs three of them typed back first (`check`);
 *  - typed words (recovery on a new phone): passed in, used once, never stored.
 *
 * Only public data comes back from the signing methods: public key, signature, key hash. The derived secret key and the
 * BIP-39 seed are wiped by phraseVault.ts.
 */
import { isVaultPhrase, RecoveryError, recoveryKeyFromPhrase, signPossessionWithPhrase, wipe, type VaultDomain } from '@omega/crypto';
import { newMnemonic, normalizeMnemonic } from '../wallet/seedWallet';

/** New words not used within this time are forgotten (write them down, check three, sign: well under 30 minutes). */
export const PENDING_WORDS_TTL_MS = 30 * 60_000;

export const NOT_24_WORDS = 'Your wallet was made with 12 words, or from a private key. A vault needs 24 words, so make new backup words for it.';
export const WORDS_EXPIRED = 'The new words were forgotten (too long ago, or Omega was locked). Make new ones.';
export const WORDS_NOT_CHECKED = 'Type three of the new words back first.';
export const WORDS_BAD_FORMAT = 'Type the 24 words, in order, with a space between them.';
export const WORDS_WRONG_VAULT = 'These words are not the backup words of this vault. Check them, or use the newest ones.';

export class VaultWordsError extends Error {
  constructor(
    readonly code: 'not_24' | 'expired' | 'not_checked' | 'bad_words' | 'wrong_vault' | 'internal',
    message: string,
  ) {
    super(message);
    this.name = 'VaultWordsError';
  }
}

/** Where the words come from. `A` is the wallet unlock (password or biometric) the platform layer needs. */
export type WordsSource<A> = { wallet: A } | 'pending' | { words: string };

export interface VaultWordsDeps<A> {
  now(): number;
  /** Runs `fn` with the built-in wallet's phrase (undefined for a private-key wallet), then drops it. */
  walletPhrase<T>(auth: A, fn: (mnemonic: string | undefined) => T): Promise<T>;
}

/** Plain-English error for anything thrown while using the words. */
export function wordsError(e: unknown): VaultWordsError {
  if (e instanceof VaultWordsError) return e;
  if (e instanceof RecoveryError && e.code === 'wrong_kit') return new VaultWordsError('wrong_vault', WORDS_WRONG_VAULT);
  if (e instanceof RecoveryError) return new VaultWordsError('bad_words', /24-word/.test(e.message) ? WORDS_BAD_FORMAT : e.message);
  return new VaultWordsError('internal', 'Could not use the backup words.');
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export class PhoneVaultWords<A> {
  private pendingWords: { bytes: Uint8Array; createdAt: number; verified: boolean } | null = null;

  constructor(private readonly d: VaultWordsDeps<A>) {}

  /** 24 new words, returned once for writing down. Replaces older pending words. Memory only. */
  create(): string[] {
    this.clear();
    const phrase = newMnemonic(24);
    this.pendingWords = { bytes: enc.encode(phrase), createdAt: this.d.now(), verified: false };
    return phrase.split(' ');
  }

  /** Forget the new words (wipes their bytes). Call on leaving the screen and when the app locks. */
  clear(): void {
    if (this.pendingWords) wipe(this.pendingWords.bytes);
    this.pendingWords = null;
  }

  /** True while new words are kept (and not expired). */
  hasPending(): boolean {
    return this.pending() !== null;
  }

  private pending(): { phrase: string; verified: boolean } | null {
    const p = this.pendingWords;
    if (!p) return null;
    const t = this.d.now();
    if (t - p.createdAt >= PENDING_WORDS_TTL_MS || t < p.createdAt) {
      this.clear();
      return null;
    }
    return { phrase: dec.decode(p.bytes), verified: p.verified };
  }

  /** Three different positions (0-based) typed back. Compared here; marks the words checked on success. */
  check(answers: readonly { index: number; word: string }[]): boolean {
    if (answers.length < 3 || new Set(answers.map((a) => a.index)).size !== answers.length) throw new VaultWordsError('bad_words', 'Type three different words.');
    const p = this.pending();
    if (!p) throw new VaultWordsError('expired', WORDS_EXPIRED);
    const words = p.phrase.split(' ');
    let diff = 0;
    for (const a of answers) {
      const want = words[a.index];
      if (want === undefined) return false;
      diff |= a.word.normalize('NFKD').trim().toLowerCase() === want ? 0 : 1;
    }
    if (diff !== 0) return false;
    this.pendingWords!.verified = true;
    return true;
  }

  /** Run `fn` with the phrase of a source. Pending words must have been checked first. Errors are plain English. */
  async withPhrase<T>(src: WordsSource<A>, fn: (phrase: string) => T): Promise<T> {
    const guard = (phrase: string) => {
      try {
        return fn(phrase);
      } catch (e) {
        throw wordsError(e);
      }
    };
    if (src === 'pending') {
      const p = this.pending();
      if (!p) throw new VaultWordsError('expired', WORDS_EXPIRED);
      if (!p.verified) throw new VaultWordsError('not_checked', WORDS_NOT_CHECKED);
      return guard(p.phrase);
    }
    if ('wallet' in src) {
      return this.d.walletPhrase(src.wallet, (m) => {
        if (!m || !isVaultPhrase(m)) throw new VaultWordsError('not_24', NOT_24_WORDS);
        return guard(normalizeMnemonic(m));
      });
    }
    const typed = normalizeMnemonic(src.words);
    if (!isVaultPhrase(typed)) throw new VaultWordsError('bad_words', WORDS_BAD_FORMAT);
    return guard(typed);
  }

  /** Public key hash of the recovery key the words make on a chain (to find a vault, or show what will be set). */
  recoveryKey(chainId: number, src: WordsSource<A>): Promise<`0x${string}`> {
    return this.withPhrase(src, (m) => recoveryKeyFromPhrase(m, chainId).keyHash.toLowerCase() as `0x${string}`);
  }

  /** Proof of possession, role RECOVERY (createVault, ROTATE_RECOVERY), bound to the vault and the challenge. */
  signPossession(domain: VaultDomain, challengeHash: `0x${string}`, src: { wallet: A } | 'pending'): Promise<{ publicKey: Uint8Array; signature: Uint8Array; keyHash: `0x${string}` }> {
    return this.withPhrase(src, (m) => {
      const r = signPossessionWithPhrase(m, domain, challengeHash);
      return { publicKey: r.publicKey, signature: r.signature, keyHash: r.keyHash.toLowerCase() as `0x${string}` };
    });
  }
}

/** Three different word positions (0-based, sorted) to type back. */
export function wordCheckPositions(count: number, rand: (n: number) => number): number[] {
  const out = new Set<number>();
  while (out.size < Math.min(3, count)) out.add(rand(count));
  return [...out].sort((a, b) => a - b);
}
