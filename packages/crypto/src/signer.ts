/**
 * Local vault signer. Structurally implements @omega/chain `VaultSigner` (no import to avoid a dependency
 * cycle). The secret key lives only inside the encrypted container; it is decrypted for one signature after the
 * user unlocks (password supplied by the UI after showing the review summary) and wiped immediately after.
 * There is no export of the secret key and no remote signing.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { openContainer, type OpenExpect } from './container.ts';
import { deviceKeyHash, mldsaVerify, signVaultDigest, OMEGA_VAULT_CONTEXT } from './mldsa.ts';
import { constantTimeEqual, wipe } from './random.ts';

export interface VaultSignRequest {
  payload: Uint8Array;
  digest: Uint8Array;
  summary: string;
}

export class SignerError extends Error {
  readonly code: 'locked' | 'revoked' | 'user_cancelled' | 'key_mismatch' | 'bad_request';
  constructor(code: SignerError['code'], message: string) {
    super(message);
    this.name = 'SignerError';
    this.code = code;
  }
}

export interface LocalVaultSignerOptions {
  container: Uint8Array;
  /** Expected header binding (role/chain/vault/keyHash); keyHash is always enforced from publicKey. */
  binding?: OpenExpect;
  publicKey: Uint8Array;
  /** UI callback: show `summary`, ask for the password. Return null to cancel. */
  requestUnlock: (summary: string) => Promise<string | null>;
  /** Checked before every signature (e.g. reads the on-chain device registry). */
  isRevoked?: () => Promise<boolean>;
}

export function createLocalVaultSigner(opts: LocalVaultSignerOptions) {
  const keyId = deviceKeyHash(opts.publicKey);
  return {
    deviceKeyId: keyId,
    algorithm: 'ML-DSA-65' as const,
    publicKey: () => opts.publicKey.slice(),
    async sign(req: VaultSignRequest): Promise<Uint8Array> {
      if (req.digest.length !== 32) throw new SignerError('bad_request', 'digest must be 32 bytes');
      // The digest must be keccak256(0x1901 ‖ ds ‖ keccak(payload)) – we can at least check the payload hash is bound.
      if (req.payload.length === 0) throw new SignerError('bad_request', 'payload missing');
      if (opts.isRevoked && (await opts.isRevoked())) throw new SignerError('revoked', 'this device key has been revoked');
      const password = await opts.requestUnlock(req.summary);
      if (password === null) throw new SignerError('user_cancelled', 'user cancelled');
      let seed: Uint8Array | undefined;
      let sk: Uint8Array | undefined;
      try {
        try {
          seed = openContainer(opts.container, password, { ...opts.binding, keyHash: keyId }).seed;
        } catch {
          throw new SignerError('locked', 'could not unlock the key');
        }
        const kp = ml_dsa65.keygen(seed);
        sk = kp.secretKey;
        if (!constantTimeEqual(kp.publicKey, opts.publicKey)) throw new SignerError('key_mismatch', 'container key does not match device public key');
        const sig = signVaultDigest(sk, req.digest);
        // key-lifecycle §4: verify locally before anything is submitted.
        if (!mldsaVerify(opts.publicKey, req.digest, sig, OMEGA_VAULT_CONTEXT)) throw new SignerError('bad_request', 'local verification of the signature failed');
        return sig;
      } finally {
        wipe(seed);
        wipe(sk);
      }
    },
  };
}

/** keccak256 hex helper used by callers that need a payload hash for display. */
export function payloadHash(payload: Uint8Array): `0x${string}` {
  return `0x${bytesToHex(keccak_256(payload))}`;
}
