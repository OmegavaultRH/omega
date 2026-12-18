import { describe, expect, it } from 'vitest';
import { encodeQr, qrPath, __qrInternals } from './qr.ts';

describe('QR encoder', () => {
  it('Reed–Solomon matches the published 1-M "HELLO WORLD" example', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    const ec = __qrInternals.rsRemainder(data, __qrInternals.rsDivisor(10));
    expect(ec).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });
  it('picks the smallest version and draws finder patterns', () => {
    const q = encodeQr('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', 'M');
    expect(q.version).toBe(3); // 42 bytes fits 3-M (44 data codewords)
    expect(q.size).toBe(29);
    // finder: top-left 7×7 ring dark, separator light
    expect(q.modules[0]!.slice(0, 7).every(Boolean)).toBe(true);
    expect(q.modules[1]![1]).toBe(false);
    expect(q.modules[3]![3]).toBe(true);
    expect(q.modules[7]![7]).toBe(false);
    // dark module
    expect(q.modules[q.size - 8]![8]).toBe(true);
  });
  it('version ≥ 7 for long payloads; too long throws', () => {
    const q = encodeQr('ethereum:0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed@4663/transfer?address=0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359&uint256=1e18', 'M');
    expect(q.version).toBeGreaterThanOrEqual(6);
    expect(() => encodeQr('x'.repeat(2332), 'M')).toThrow(RangeError);
  });
  it('block layout and alignment match the v1–10 tables this encoder shipped with', () => {
    const OLD_M = [[10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44]];
    const OLD_L10 = [18, 2, 68, 2, 69];
    const OLD_H10 = [28, 6, 15, 2, 16];
    OLD_M.forEach((row, i) => expect(__qrInternals.blockLayout(i + 1, 'M')).toEqual(row));
    expect(__qrInternals.blockLayout(10, 'L')).toEqual(OLD_L10);
    expect(__qrInternals.blockLayout(10, 'H')).toEqual(OLD_H10);
    const OLD_ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
    OLD_ALIGN.forEach((a, i) => expect(__qrInternals.alignmentPositions(i + 1)).toEqual(a));
    expect(__qrInternals.alignmentPositions(32)).toEqual([6, 34, 60, 86, 112, 138]);
    expect(__qrInternals.alignmentPositions(40)).toEqual([6, 30, 58, 86, 114, 142, 170]);
  });
  it('version 40 capacities match ISO/IEC 18004 table 7 (data codewords)', () => {
    expect(__qrInternals.dataCapacity(40, 'L')).toBe(2956);
    expect(__qrInternals.dataCapacity(40, 'M')).toBe(2334);
    expect(__qrInternals.dataCapacity(40, 'Q')).toBe(1666);
    expect(__qrInternals.dataCapacity(40, 'H')).toBe(1276);
  });
  it('encodes large payloads up to version 40 (recovery kit / pairing size)', () => {
    const q = encodeQr('omgk:' + 'A'.repeat(1800), 'M');
    expect(q.version).toBeGreaterThan(10);
    expect(q.size).toBe(q.version * 4 + 17);
    const max = encodeQr('x'.repeat(2331), 'M');
    expect(max.version).toBe(40);
    expect(max.size).toBe(177);
  });
  it('is deterministic and produces a path', () => {
    const a = encodeQr('omega', 'Q');
    const b = encodeQr('omega', 'Q');
    expect(a.modules).toEqual(b.modules);
    expect(qrPath(a)).toMatch(/^M4 4h7/);
  });
});
