/**
 * Vault recovery key from a 24-word phrase (owner decision 2026-12-17: no recovery file to download).
 *
 * The phrase (BIP-39, 256-bit entropy) → BIP-39 seed (PBKDF2-HMAC-SHA512, as every wallet) → HKDF-SHA256 with an
 * OMEGA-only salt and the chain id → the 32-byte ML-DSA-65 seed ξ (FIPS 204 KeyGen_internal) → the recovery key pair.
 *
 * - One-way and separate: the Ethereum key from the same phrase (BIP-32 m/44'/60'/…) and this key share nothing but the
 *   phrase. Breaking the Ethereum key (e.g. with a quantum computer) reveals neither the phrase nor this key.
 * - Only 24 words: 12 words are 128 bits, about 2^64 work for a quantum (Grover) search, which is not enough here.
 * - A key the contracts would refuse (red-team VR-03, about never for an honest seed) moves to the next counter, so the
 *   same phrase always gives the same accepted key.
 * - The seed and the secret key are wiped after use (best effort in JS).
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { possessionDigest, recoveryDigest, type RecoveryRequest, type VaultDomain } from './authPayload.ts';
import { deviceKeyHash, isAcceptableMldsa65PublicKey, mldsaKeygen, signVaultDigest, verifyVaultDigest } from './mldsa.ts';
import { RecoveryError } from './recovery.ts';
import { wipe } from './random.ts';

const enc = new TextEncoder();
export const PHRASE_VAULT_SALT = enc.encode('OMEGA/PQVAULT/recovery-from-phrase/v1');

/** Lowercase, single-spaced, NFKD (same as the wallet). */
const norm = (s: string) => s.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');

/** True for a valid 24-word English BIP-39 phrase: the only kind that may back up a vault. */
export function isVaultPhrase(mnemonic: string): boolean {
  const n = norm(mnemonic);
  return n.split(' ').length === 24 && validateMnemonic(n, wordlist);
}

function withRecoveryKey<T>(mnemonic: string, chainId: number, use: (kp: { publicKey: Uint8Array; secretKey: Uint8Array }) => T): T {
  if (!isVaultPhrase(mnemonic)) throw new RecoveryError('bad_input', 'a vault needs a valid 24-word recovery phrase');
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new RecoveryError('bad_input', 'bad chain id');
  const bip39 = mnemonicToSeedSync(norm(mnemonic));
  try {
    for (let i = 0; i < 16; i++) {
      const seed = hkdf(sha256, bip39, PHRASE_VAULT_SALT, enc.encode(`chain:${chainId}|key:recovery|try:${i}`), 32);
      const kp = mldsaKeygen(seed);
      wipe(seed);
      if (!isAcceptableMldsa65PublicKey(kp.publicKey)) {
        wipe(kp.secretKey);
        continue;
      }
      try {
        return use(kp);
      } finally {
        wipe(kp.secretKey);
      }
    }
    throw new RecoveryError('bad_input', 'no acceptable recovery key from this phrase');
  } finally {
    wipe(bip39);
  }
}

/** The vault recovery key of a phrase on a chain: public part only. */
export function recoveryKeyFromPhrase(mnemonic: string, chainId: number): { publicKey: Uint8Array; keyHash: `0x${string}` } {
  return withRecoveryKey(mnemonic, chainId, (kp) => ({ publicKey: kp.publicKey, keyHash: deviceKeyHash(kp.publicKey) }));
}

/** Proof of possession (role 2, recovery) for createVault, signed with the phrase's recovery key. */
export function signPossessionWithPhrase(mnemonic: string, domain: VaultDomain, challengeHash: `0x${string}`): { publicKey: Uint8Array; signature: Uint8Array; keyHash: `0x${string}` } {
  return withRecoveryKey(mnemonic, domain.chainId, (kp) => {
    const keyHash = deviceKeyHash(kp.publicKey);
    const digest = hexToBytes(possessionDigest(domain, 2, keyHash, challengeHash).slice(2));
    const signature = signVaultDigest(kp.secretKey, digest);
    if (!verifyVaultDigest(kp.publicKey, digest, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash };
  });
}

/** Recovery request (OmegaVaultRecovery) signed with the phrase's recovery key: the words stand in for the kit file. */
export function signRecoveryWithPhrase(
  mnemonic: string,
  domain: VaultDomain,
  expectedRecoveryKeyHash: `0x${string}`,
  request: RecoveryRequest,
): { publicKey: Uint8Array; signature: Uint8Array; keyHash: `0x${string}`; digest: `0x${string}` } {
  return withRecoveryKey(mnemonic, domain.chainId, (kp) => {
    const keyHash = deviceKeyHash(kp.publicKey);
    if (keyHash.toLowerCase() !== expectedRecoveryKeyHash.toLowerCase()) throw new RecoveryError('wrong_kit', 'these words are not the recovery phrase of this vault');
    if (request.newDeviceKeyHash.toLowerCase() === keyHash.toLowerCase()) throw new RecoveryError('bad_input', 'the new device key must differ from the recovery key');
    const digest = recoveryDigest(domain, keyHash, request);
    const d = hexToBytes(digest.slice(2));
    const signature = signVaultDigest(kp.secretKey, d);
    if (!verifyVaultDigest(kp.publicKey, d, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash, digest };
  });
}
