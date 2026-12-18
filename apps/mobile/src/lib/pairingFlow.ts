/**
 * QR pairing flow (docs/key-lifecycle.md §5) on top of @omega/crypto. Pure; the screens render these states.
 *
 * Approver (device A, unlocked):  startOffer → show QR + countdown → receive RESPONSE frames → verifyResponse →
 *   show SAS + label + vault + chain → user confirms SAS on both screens → approve() builds ENROLL_DEVICE.
 * New device (B):  scan → classifyScan → acceptOffer (strict parse, anti-spoof) → keygen + PoP → show SAS → show
 *   RESPONSE frames for A to scan.
 *
 * No secret is ever put in a QR code: the OFFER holds public session data; the RESPONSE holds B's public key and a
 * proof-of-possession signature. Integrity comes from the SAS comparison, not from the transport.
 */
import {
  createPairingAnswer,
  PairingError,
  parsePairingOffer,
  DEVICE_KDF_OWASP_FLOOR,
  type PairingOffer,
  type KdfParams,
} from '@omega/crypto';
import { getChain } from '@omega/chain';
import { checkAddressInput } from './address';
import { looksSecret } from './deeplink';

export const SUPPORTED_PAIRING_CHAINS = [4663, 46630, 31337] as const;

export type ScanKind =
  | { kind: 'pair_offer'; text: string }
  | { kind: 'pair_response_frame'; text: string }
  | { kind: 'address'; address: `0x${string}` }
  | { kind: 'secret_refused'; message: string }
  | { kind: 'unknown'; message: string };

/** Classifies scanned QR text. Secret-looking content is dropped immediately (not stored, not displayed). */
export function classifyScan(text: string): ScanKind {
  const t = text.trim();
  if (t.startsWith('omega-pair:')) return { kind: 'pair_offer', text: t };
  if (t.startsWith('omega-pairresp:')) return { kind: 'pair_response_frame', text: t };
  const eip681 = /^ethereum:(0x[0-9a-fA-F]{40})(?:@(\d+))?$/.exec(t);
  const cand = eip681 ? eip681[1]! : t;
  const a = checkAddressInput(cand);
  if (a.ok) return { kind: 'address', address: a.address };
  if (looksSecret(t)) return { kind: 'secret_refused', message: 'This code looks like a private key or recovery phrase. OMEGA never asks you to scan one, and it has not been kept. If someone asked you to scan it, stop.' };
  return { kind: 'unknown', message: 'This isn\'t an OMEGA linking code or an address.' };
}

export function formatCountdown(secondsLeft: number): string {
  const s = Math.max(0, Math.floor(secondsLeft));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface OfferContext {
  offer: PairingOffer;
  chainName: string;
  vault: `0x${string}`;
  secondsLeft: number;
  /** Anti-spoof notes shown on B before generating a key. */
  warnings: string[];
}

/** Device B: strict parse plus context checks (expected vault if the user already knows it). */
export function acceptOffer(text: string, opts: { nowSeconds: bigint; expectedVault?: string }): OfferContext {
  const offer = parsePairingOffer(text, { supportedChainIds: SUPPORTED_PAIRING_CHAINS, nowSeconds: opts.nowSeconds });
  const chain = getChain(offer.chainId);
  const vault = checkAddressInput(offer.vault);
  if (!vault.ok) throw new PairingError('format', 'bad vault address');
  const warnings: string[] = [];
  if (opts.expectedVault) {
    const e = checkAddressInput(opts.expectedVault);
    if (!e.ok || e.address !== vault.address) throw new PairingError('format', 'This code is for a different vault than the one you selected. Do not continue.');
  }
  if (offer.chainId !== 4663) warnings.push(`This pairing is for ${chain?.name ?? `chain ${offer.chainId}`}, not Robinhood Chain mainnet.`);
  warnings.push('Only continue if you are holding your own other device, and it shows this vault right now.');
  return { offer, chainName: chain?.name ?? `Chain ${offer.chainId}`, vault: vault.address, secondsLeft: Number(offer.expiry - opts.nowSeconds), warnings };
}

/**
 * Device B: generate a fresh device key from the OS CSPRNG, answer the offer with a proof of possession, and seal the
 * key into an OMGK container under the user's passphrase (shared @omega/crypto createPairingAnswer). Phones default to
 * the OWASP-floor KDF (Argon2id 19 MiB, t=2) so sealing stays fast on older devices. Returns the container (to store),
 * frames (to display), the same frames as copyable text, and the SAS. The seed and secret key are wiped inside.
 */
export function respondToOffer(offer: PairingOffer, label: string, opts: { passphrase: string; kdf?: KdfParams; allowWeakKdf?: boolean }) {
  const a = createPairingAnswer(offer, label, { passphrase: opts.passphrase, kdf: opts.kdf ?? DEVICE_KDF_OWASP_FLOOR, ...(opts.allowWeakKdf ? { allowWeakKdf: true } : {}) });
  return { keyHash: a.keyHash, challengeHash: a.challengeHash, sas: a.sas, fingerprint: a.fingerprint, frames: a.frames, text: a.text, container: a.container };
}

/** Device A: the shared approver (camera frames or pasted answer text, optional typed-code check). */
export { PairingApprover, pairingAnswerText } from '@omega/crypto';

export type DeviceRecord = { keyHash: string; label: string; addedAt: number; status: 'active-local' | 'enroll-prepared' | 'revoke-prepared'; thisDevice: boolean };

/**
 * After the vault reports `isDeviceActive(keyHash) == true`, the local record for that key becomes active. Only a
 * record still waiting to be added ('enroll-prepared') changes; anything else is returned as is.
 */
export function markDeviceLinked<D extends DeviceRecord>(devices: readonly D[], keyHash: string): D[] {
  const k = keyHash.toLowerCase();
  return devices.map((d) => (d.keyHash.toLowerCase() === k && d.status === 'enroll-prepared' ? { ...d, status: 'active-local' as const } : d));
}

export const PAIRING_ERROR_TEXT: Record<PairingError['code'], string> = {
  format: 'This isn\'t a valid OMEGA linking code.',
  version: 'This code is from a newer or older version this app doesn\'t support.',
  unsupported_chain: 'This code is for a network this app doesn\'t support.',
  expired: 'This code has expired. Start again on your other device.',
  too_far_future: 'This code has a strange expiry time. It may be fake.',
  unknown_session: 'This answer doesn\'t belong to the code shown on this device.',
  session_used: 'This code was already used. Start again.',
  bad_possession: 'The new device couldn\'t prove it holds its key. Don\'t approve it.',
  label: 'The device name is too long or contains hidden characters.',
};
