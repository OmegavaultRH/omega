/**
 * Invisible / control / bidi character classes, built from code points so the source stays plain ASCII.
 */
type R = number | [number, number];
const hex = (n: number) => '\\u' + n.toString(16).padStart(4, '0');
function cls(ranges: R[]): string {
  return '[' + ranges.map((r) => (Array.isArray(r) ? hex(r[0]) + '-' + hex(r[1]) : hex(r))).join('') + ']';
}

/** Controls, NBSP, soft hyphen, zero-width, bidi overrides/isolates, BOM, filler characters. */
export const HIDDEN_RANGES: R[] = [
  [0x0000, 0x001f], [0x007f, 0x009f], 0x00a0, 0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e,
  [0x2000, 0x200f], [0x2028, 0x202f], [0x205f, 0x206f], 0x3000, 0x3164, 0xfeff, 0xffa0,
];
export const HIDDEN_CHARS = new RegExp(cls(HIDDEN_RANGES));
/** For links: also reject the ASCII space. */
export const LINK_FORBIDDEN_CHARS = new RegExp(cls([...HIDDEN_RANGES, 0x0020]));
