/**
 * Address input validation (watch mode, send recipient). EIP-55: an all-lowercase or all-uppercase address has no
 * checksum and is accepted with a notice; a mixed-case address MUST match its checksum exactly.
 */
import { getAddress } from 'viem';
import { HIDDEN_CHARS } from './chars';

export type AddressCheck =
  | { ok: true; address: `0x${string}`; checksum: 'valid' | 'absent' }
  | { ok: false; reason: 'empty' | 'hidden_characters' | 'format' | 'bad_checksum' | 'zero_address' };

// Zero-width, bidi controls, BOM, NBSP and other invisible characters that can hide substitution.
const HIDDEN = HIDDEN_CHARS;

export function checkAddressInput(raw: string): AddressCheck {
  if (HIDDEN.test(raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ''))) return { ok: false, reason: 'hidden_characters' };
  const s = raw.trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return { ok: false, reason: 'format' };
  const body = s.slice(2);
  const checksummed = getAddress(s.toLowerCase());
  if (/^0x0{40}$/.test(s)) return { ok: false, reason: 'zero_address' };
  if (body === body.toLowerCase() || body === body.toUpperCase()) return { ok: true, address: checksummed, checksum: 'absent' };
  return s === checksummed ? { ok: true, address: checksummed, checksum: 'valid' } : { ok: false, reason: 'bad_checksum' };
}

/** Groups of 4 for safe visual comparison: 0x1234 5678 9abc … (full address, never truncated in review). */
export function chunkAddress(a: string): string[] {
  const body = a.slice(2);
  const out: string[] = [];
  for (let i = 0; i < body.length; i += 4) out.push(body.slice(i, i + 4));
  return out;
}

export const ADDRESS_ERRORS: Record<Exclude<AddressCheck, { ok: true }>['reason'], string> = {
  empty: 'Enter an address.',
  hidden_characters: 'This text contains hidden characters. Paste the address again from a source you trust.',
  format: 'Not an address: expected 0x followed by 40 hexadecimal characters.',
  bad_checksum: 'Checksum mismatch: one or more letters have the wrong case. The address may be mistyped or altered.',
  zero_address: 'The zero address burns funds. It cannot be used here.',
};
