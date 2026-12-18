import { keccak256, toBytes } from 'viem';
import { describe, expect, it } from 'vitest';
import { identicon, identiconSvg } from './identicon.ts';

/** The algorithm the apps used before (apps/web/src/flows/anyToken.ts, extension, mobile). */
function legacy(address: string) {
  const bytes = keccak256(toBytes(address.toLowerCase())).slice(2);
  const byte = (i: number) => parseInt(bytes.slice(i * 2, i * 2 + 2), 16);
  const hue = Math.round((byte(0) / 255) * 360);
  const hue2 = (hue + 120 + Math.round((byte(1) / 255) * 120)) % 360;
  const cells: boolean[] = [];
  for (let row = 0; row < 5; row++) {
    const half = [0, 1, 2].map((c) => (byte(2 + row * 3 + c) & 1) === 1);
    cells.push(half[0]!, half[1]!, half[2]!, half[1]!, half[0]!);
  }
  return { hue, hue2, cells };
}

describe('identicon', () => {
  it('is deterministic, case-insensitive and identical to the previous app identicons', () => {
    for (const a of ['0x98f6d4e73659b91b5244e2b26b0942689664417b', '0xE41713F458AFB3ED8115839FADE15612711FD5CD', '0x0000000000000000000000000000000000000001']) {
      expect(identicon(a)).toEqual(legacy(a));
      expect(identicon(a)).toEqual(identicon(a.toUpperCase().replace('0X', '0x')));
    }
    expect(identicon('0x98f6d4e73659b91b5244e2b26b0942689664417b')).not.toEqual(identicon('0x98f6d4e73659b91b5244e2b26b0942689664417c'));
  });

  it('renders a self-contained SVG with no text from the token', () => {
    const s = identiconSvg('0x98f6d4e73659b91b5244e2b26b0942689664417b');
    expect(s.startsWith('<svg')).toBe(true);
    expect(s).not.toMatch(/<text|href|script/);
  });
});
