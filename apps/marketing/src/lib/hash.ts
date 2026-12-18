import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** keccak256 of a UTF-8 string, as 0x-prefixed hex (used by the simulated rooms; nothing here signs). */
export function keccakText(text: string): string {
  return `0x${bytesToHex(keccak_256(utf8ToBytes(text)))}`;
}

/** 0x1234…abcd: first `head` and last `tail` characters, untouched when already short. */
export const short = (s: string, head = 6, tail = 4): string => (s.length > head + tail + 2 ? `${s.slice(0, head)}…${s.slice(-tail)}` : s);

export { hashToId } from './fragment.ts';
