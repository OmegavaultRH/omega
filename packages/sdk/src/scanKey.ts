/**
 * Stealth scanning key transfer format, `omega-sk1:<viewingKey>:<spendingPublicKey>` (32-byte viewing key, 33-byte
 * compressed spending public key, lowercase hex). It lets a second OMEGA client (the extension) find incoming stealth
 * payments. It can SEE every incoming payment, past and future; it cannot spend (docs/privacy/stealth-addresses.md).
 */
import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { normalizePublicKey, type StealthViewer } from '@omega/crypto';

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export const SCAN_KEY_PREFIX = 'omega-sk1:';

export function formatScanKey(v: { viewingKey: Uint8Array | Hex; spendingPublicKey: Uint8Array | Hex }): string {
  const vk = typeof v.viewingKey === 'string' ? v.viewingKey.toLowerCase() : bytesToHex(v.viewingKey);
  const sp = typeof v.spendingPublicKey === 'string' ? v.spendingPublicKey.toLowerCase() : bytesToHex(v.spendingPublicKey);
  const s = `${SCAN_KEY_PREFIX}${vk}:${sp}`;
  parseScanKey(s);
  return s;
}

/** Strict parse; the result holds key material (wipe `viewingKey` when done). */
export function parseScanKey(input: string): StealthViewer {
  const m = /^omega-sk1:(0x[0-9a-f]{64}):(0x0[23][0-9a-f]{64})$/.exec(input.trim());
  if (!m) throw new Error('not an omega-sk1 scanning key');
  const k = BigInt(m[1]!);
  if (k === 0n || k >= SECP256K1_N) throw new Error('viewing key is not a valid secp256k1 scalar');
  let spendingPublicKey: Uint8Array;
  try {
    spendingPublicKey = normalizePublicKey(m[2]!);
  } catch {
    throw new Error('spending public key is not a curve point');
  }
  return { viewingKey: hexToBytes(m[1] as Hex), spendingPublicKey };
}
