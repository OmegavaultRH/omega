/**
 * Key operations (docs/key-lifecycle.md). Runs inside a dedicated Web Worker in the browser (workers/keys.worker.ts)
 * so the page never holds a seed or secret key; tests call these functions directly.
 *
 * - Device seeds and recovery seeds come from separate CSPRNG draws (crypto.getRandomValues).
 * - Only the encrypted OMGK container leaves this module. Seeds/secret keys are wiped after use (best effort in JS;
 *   garbage-collected copies may survive — documented in the key-lifecycle spec).
 * - Every signature is verified locally before it is returned.
 */
import { hexToBytes } from 'viem';
import {
  createRecoveryKit,
  deviceKeyHash,
  mldsaKeygen,
  openContainer,
  possessionDigest,
  randomBytes,
  ROLE_DEVICE,
  ROLE_RECOVERY,
  sealContainer,
  signVaultDigest,
  vaultAuthDigest,
  verifyRecoveryKit,
  verifyVaultDigest,
  wipe,
  type VaultAction,
  type BackupCheck,
  createPairingAnswer,
  parsePairingOffer,
  signRecoveryRequest,
  type RecoveryRequest,
  recoveryKeyFromPhrase,
  signPossessionWithPhrase,
  signRecoveryWithPhrase,
} from '@omega/crypto';

/** Chains a web pairing offer may name: Robinhood Chain mainnet, Base (staged-factory vaults) and the local devnet. */
export const WEB_PAIRING_CHAINS = [4663, 8453, 31337] as const;

export interface PairingAnswerResult {
  container: Uint8Array;
  publicKey: Uint8Array;
  keyHash: `0x${string}`;
  sas: string;
  fingerprint: string;
  frames: string[];
  text: string;
  vault: `0x${string}`;
  chainId: number;
  expiry: string;
}

/**
 * New device (B): parse the vault device's offer strictly, make a fresh device key here, answer with its public key and
 * proof of possession. Only public data and the encrypted container leave the worker.
 */
export function answerPairing(offerUri: string, label: string, passphrase: string, nowSeconds: number): PairingAnswerResult {
  const offer = parsePairingOffer(offerUri, { supportedChainIds: WEB_PAIRING_CHAINS, nowSeconds: BigInt(nowSeconds) });
  const a = createPairingAnswer(offer, label, { passphrase });
  return { container: a.container, publicKey: a.publicKey, keyHash: a.keyHash, sas: a.sas, fingerprint: a.fingerprint, frames: a.frames, text: a.text, vault: offer.vault, chainId: offer.chainId, expiry: offer.expiry.toString() };
}

/** Recovery kit signature over OmegaVaultRecovery (key-lifecycle §6.3). Runs in the isolated recovery worker. */
export function signRecovery(kit: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, expectedRecoveryKeyHash: `0x${string}`, request: RecoveryRequest): SignedProof & { digest: `0x${string}` } {
  const s = signRecoveryRequest(kit, passphrase, domain, expectedRecoveryKeyHash, request);
  return { publicKey: s.publicKey, signature: s.signature, keyHash: s.keyHash, digest: s.digest };
}

export interface DeviceKeyResult {
  container: Uint8Array;
  publicKey: Uint8Array;
  keyHash: `0x${string}`;
  selfTest: boolean;
}

export function createDeviceKey(passphrase: string, chainId: number): DeviceKeyResult {
  const seed = randomBytes(32);
  let sk: Uint8Array | undefined;
  try {
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    // §2.5 self-test: sign a random value and verify it.
    const probe = randomBytes(32);
    const selfTest = verifyVaultDigest(kp.publicKey, probe, signVaultDigest(sk, probe));
    if (!selfTest) throw new Error('key self-test failed');
    const container = sealContainer({ seed, passphrase, role: ROLE_DEVICE, chainId });
    return { container, publicKey: kp.publicKey, keyHash: deviceKeyHash(kp.publicKey), selfTest };
  } finally {
    wipe(seed, sk);
  }
}

export interface RecoveryKitResult {
  container: Uint8Array;
  recoveryKeyHash: `0x${string}`;
  warning: string;
}

export function createRecovery(passphrase: string, chainId: number): RecoveryKitResult {
  const kit = createRecoveryKit({ passphrase, chainId });
  return { container: kit.container, recoveryKeyHash: kit.recoveryKeyHash, warning: kit.warning };
}

export function verifyRecovery(container: Uint8Array, passphrase: string, expectedHash: `0x${string}`): BackupCheck {
  return verifyRecoveryKit(container, passphrase, expectedHash);
}

export interface SignedProof {
  publicKey: Uint8Array;
  signature: Uint8Array;
  keyHash: `0x${string}`;
}

/** Proof of possession (§6.2) for vault creation / enrollment. */
export function signPossession(container: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, role: 1 | 2, challengeHash: `0x${string}`): SignedProof {
  const { seed, header } = openContainer(container, passphrase, { role: role === 1 ? ROLE_DEVICE : ROLE_RECOVERY });
  let sk: Uint8Array | undefined;
  try {
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const digest = hexToBytes(possessionDigest(domain, role, header.keyHash, challengeHash));
    const signature = signVaultDigest(sk, digest);
    if (!verifyVaultDigest(kp.publicKey, digest, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash: header.keyHash };
  } finally {
    wipe(seed, sk);
  }
}

/** Device authorization of a vault action (§6.1). The UI must have shown describeVaultAction first. */
export function signAction(container: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, action: VaultAction): SignedProof & { digest: `0x${string}` } {
  const { seed, header } = openContainer(container, passphrase, { role: ROLE_DEVICE });
  let sk: Uint8Array | undefined;
  try {
    if (header.keyHash !== action.deviceKeyHash.toLowerCase()) throw new Error('this key is not the action signer');
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const digest = vaultAuthDigest(domain, action);
    const d = hexToBytes(digest);
    const signature = signVaultDigest(sk, d);
    if (!verifyVaultDigest(kp.publicKey, d, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash: header.keyHash, digest };
  } finally {
    wipe(seed, sk);
  }
}

/** Unlock test without signing (used by the "locked keys" screen). */
export function checkUnlock(container: Uint8Array, passphrase: string): { ok: true; keyHash: `0x${string}` } | { ok: false } {
  try {
    const { seed, header } = openContainer(container, passphrase);
    wipe(seed);
    return { ok: true, keyHash: header.keyHash };
  } catch {
    return { ok: false };
  }
}

/** Vault recovery key made from 24 words (no kit file): only its hash leaves. */
export function phraseRecoveryKey(mnemonic: string, chainId: number): { keyHash: `0x${string}` } {
  return { keyHash: recoveryKeyFromPhrase(mnemonic, chainId).keyHash };
}

/** Same device key under a new passphrase (the Omega Wallet password changed). Seed, role and chain stay. */
export function resealDevice(container: Uint8Array, oldPassphrase: string, newPassphrase: string): { container: Uint8Array; keyHash: `0x${string}` } {
  const { seed, header } = openContainer(container, oldPassphrase, { role: ROLE_DEVICE });
  try {
    const vault = /^0x0{40}$/i.test(header.vault) ? undefined : header.vault;
    return { container: sealContainer({ seed, passphrase: newPassphrase, role: ROLE_DEVICE, chainId: header.chainId, ...(vault ? { vault } : {}) }), keyHash: header.keyHash };
  } finally {
    wipe(seed);
  }
}

export type KeyOp =
  | { op: 'createDeviceKey'; passphrase: string; chainId: number }
  | { op: 'createRecovery'; passphrase: string; chainId: number }
  | { op: 'verifyRecovery'; container: Uint8Array; passphrase: string; expectedHash: `0x${string}` }
  | { op: 'signPossession'; container: Uint8Array; passphrase: string; domain: { chainId: number; vault: `0x${string}` }; role: 1 | 2; challengeHash: `0x${string}` }
  | { op: 'signAction'; container: Uint8Array; passphrase: string; domain: { chainId: number; vault: `0x${string}` }; action: VaultAction }
  | { op: 'checkUnlock'; container: Uint8Array; passphrase: string }
  | { op: 'answerPairing'; offer: string; label: string; passphrase: string; nowSeconds: number }
  | { op: 'signRecovery'; container: Uint8Array; passphrase: string; domain: { chainId: number; vault: `0x${string}` }; expectedHash: `0x${string}`; request: RecoveryRequest }
  | { op: 'phraseRecoveryKey'; mnemonic: string; chainId: number }
  | { op: 'signPossessionPhrase'; mnemonic: string; domain: { chainId: number; vault: `0x${string}` }; challengeHash: `0x${string}` }
  | { op: 'signRecoveryPhrase'; mnemonic: string; domain: { chainId: number; vault: `0x${string}` }; expectedHash: `0x${string}`; request: RecoveryRequest }
  | { op: 'resealDevice'; container: Uint8Array; oldPassphrase: string; newPassphrase: string };

export function runKeyOp(m: KeyOp): unknown {
  switch (m.op) {
    case 'createDeviceKey':
      return createDeviceKey(m.passphrase, m.chainId);
    case 'createRecovery':
      return createRecovery(m.passphrase, m.chainId);
    case 'verifyRecovery':
      return verifyRecovery(m.container, m.passphrase, m.expectedHash);
    case 'signPossession':
      return signPossession(m.container, m.passphrase, m.domain, m.role, m.challengeHash);
    case 'signAction':
      return signAction(m.container, m.passphrase, m.domain, m.action);
    case 'checkUnlock':
      return checkUnlock(m.container, m.passphrase);
    case 'answerPairing':
      return answerPairing(m.offer, m.label, m.passphrase, m.nowSeconds);
    case 'signRecovery':
      return signRecovery(m.container, m.passphrase, m.domain, m.expectedHash, m.request);
    case 'phraseRecoveryKey':
      return phraseRecoveryKey(m.mnemonic, m.chainId);
    case 'signPossessionPhrase': {
      const s = signPossessionWithPhrase(m.mnemonic, m.domain, m.challengeHash);
      return { publicKey: s.publicKey, signature: s.signature, keyHash: s.keyHash };
    }
    case 'signRecoveryPhrase':
      return signRecoveryWithPhrase(m.mnemonic, m.domain, m.expectedHash, m.request);
    case 'resealDevice':
      return resealDevice(m.container, m.oldPassphrase, m.newPassphrase);
  }
}
