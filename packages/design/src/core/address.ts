/** EIP-55 checksum + poisoning-safe display helpers. Framework-free. */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

const HEX40 = /^0x[0-9a-fA-F]{40}$/;

export function isAddress(s: string): boolean {
  return HEX40.test(s);
}

export function toChecksumAddress(addr: string): `0x${string}` {
  if (!isAddress(addr)) throw new Error('not a 20-byte hex address');
  const lower = addr.slice(2).toLowerCase();
  const hash = keccak_256(utf8ToBytes(lower));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const nibble = (hash[i >> 1]! >> (i % 2 === 0 ? 4 : 0)) & 0xf;
    const c = lower[i]!;
    out += nibble >= 8 ? c.toUpperCase() : c;
  }
  return out as `0x${string}`;
}

/** 'valid' (checksummed or all one case), 'mismatch' (mixed case that fails EIP-55), 'invalid'. */
export function checksumStatus(addr: string): 'valid' | 'mismatch' | 'invalid' {
  if (!isAddress(addr)) return 'invalid';
  const body = addr.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return 'valid';
  return toChecksumAddress(addr) === addr ? 'valid' : 'mismatch';
}

export interface AddressParts {
  prefix: '0x';
  head: string;
  middle: string;
  tail: string;
}

/** Splits a checksummed address so the first and last 4 can be highlighted (address-poisoning defence). */
export function addressParts(addr: string, n = 4): AddressParts {
  const c = toChecksumAddress(addr).slice(2);
  return { prefix: '0x', head: c.slice(0, n), middle: c.slice(n, 40 - n), tail: c.slice(40 - n) };
}

/** Groups of 4 for the full read-out: "5aAe b605 3F3E …". */
export function groupHex(s: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}
