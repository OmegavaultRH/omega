/**
 * Deterministic identicon for a token address: a 5×5 mirrored grid and two hues from keccak256(address bytes).
 * Generated locally from the address only, never from a remote image, so two tokens with the same name always look
 * different. Same algorithm (and output) as the identicons the apps drew before this package existed.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { hexToBytes } from '@noble/hashes/utils.js';

export interface IdenticonSpec {
  hue: number;
  hue2: number;
  /** 25 cells, row-major. */
  cells: boolean[];
}

export function identicon(address: string): IdenticonSpec {
  const a = address.toLowerCase();
  const bytes = /^0x[0-9a-f]*$/.test(a) && a.length % 2 === 0 ? hexToBytes(a.slice(2)) : new TextEncoder().encode(a);
  const h = keccak_256(bytes);
  const hue = Math.round((h[0]! / 255) * 360);
  const hue2 = (hue + 120 + Math.round((h[1]! / 255) * 120)) % 360;
  const cells: boolean[] = [];
  for (let row = 0; row < 5; row++) {
    const half = [0, 1, 2].map((c) => (h[2 + row * 3 + c]! & 1) === 1);
    cells.push(half[0]!, half[1]!, half[2]!, half[1]!, half[0]!);
  }
  return { hue, hue2, cells };
}

/** The identicon as a standalone SVG string (for data: URLs, React Native SVG, or tests). Contains no text input. */
export function identiconSvg(address: string, size = 30): string {
  const { hue, hue2, cells } = identicon(address);
  const rects = cells.map((on, i) => (on ? `<rect x="${(4.4 + (i % 5) * 4.24).toFixed(2)}" y="${(4.4 + Math.floor(i / 5) * 4.24).toFixed(2)}" width="4.3" height="4.3" fill="hsl(${hue} 55% 38%)"/>` : '')).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 30 30"><rect width="30" height="30" rx="15" fill="hsl(${hue2} 35% 92%)"/>${rects}</svg>`;
}
