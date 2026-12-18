import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { VERIFIED_TOKENS } from './list.ts';
import { normalizeLogo } from './normalize.ts';
import { closestLogo, dhashFromGray, hammingHex, LOOKALIKE_MAX_DISTANCE, DHASH_W, DHASH_H } from './phash.ts';

const dir = fileURLToPath(new URL('../logos/', import.meta.url));
const unique = [...new Map(VERIFIED_TOKENS.map((t) => [t.file, t])).values()];
const raw = (f: (x: number, y: number) => [number, number, number]) => {
  const b = Buffer.alloc(128 * 128 * 3);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) b.set(f(x, y), (y * 128 + x) * 3);
  return sharp(b, { raw: { width: 128, height: 128, channels: 3 } }).png().toBuffer();
};

describe('dHash', () => {
  it('is deterministic and bit-exact on a known gradient', () => {
    const px = Array.from({ length: DHASH_W * DHASH_H }, (_, i) => 255 - (i % DHASH_W) * 10);
    expect(dhashFromGray(px)).toBe('f'.repeat(64));
    expect(hammingHex('f'.repeat(64), '0'.repeat(64))).toBe(256);
    expect(() => hammingHex('ab', 'cd')).toThrow();
  });

  it('a disguised copy of a verified logo stays within the lookalike distance', async () => {
    for (const t of unique) {
      const png = readFileSync(dir + t.file);
      const copies = [
        await sharp(png).flatten({ background: '#fff' }).jpeg({ quality: 60 }).toBuffer(),
        await sharp(png).resize(400, 400).webp().toBuffer(),
        await sharp(png).modulate({ brightness: 1.08 }).png().toBuffer(),
        await sharp(png).flatten({ background: '#000' }).png().toBuffer(),
        await sharp(png).flatten({ background: '#123456' }).png().toBuffer(),
      ];
      for (const c of copies) {
        const n = await normalizeLogo(sharp, c);
        expect(closestLogo([n.dhash, n.dhashDark], [t])!.distance, t.symbol).toBeLessThanOrEqual(LOOKALIKE_MAX_DISTANCE);
      }
    }
  }, 30_000);

  it('padding on a transparent margin is seen through for round logos', async () => {
    for (const sym of ['ETH', 'USDG', 'USDC', 'GLD']) {
      const t = unique.find((x) => x.symbol === sym)!;
      const png = readFileSync(dir + t.file);
      const padded = await sharp(png).extend({ top: 10, bottom: 10, left: 10, right: 10, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      const n = await normalizeLogo(sharp, padded);
      expect(closestLogo([n.dhash, n.dhashDark], [t])!.distance, sym).toBeLessThanOrEqual(LOOKALIKE_MAX_DISTANCE);
    }
  });

  it('unrelated pictures are not flagged', async () => {
    let s = 7;
    const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff), s & 255);
    const pics = [
      await raw(() => [rand(), rand(), rand()]),
      await raw((x, y) => ((x - 64) ** 2 + (y - 64) ** 2 < 3600 ? [220, 30, 30] : [255, 255, 255])),
      await raw((x) => [0, 2 * x, 255 - 2 * x]),
      await raw((x, y) => ((x + y) % 32 < 16 ? [200, 0, 200] : [0, 0, 0])),
      await raw((x, y) => (Math.abs(x - 64) + Math.abs(y - 64) < 50 ? [90, 90, 160] : [255, 255, 255])),
    ];
    for (const p of pics) {
      const n = await normalizeLogo(sharp, p);
      expect(closestLogo([n.dhash, n.dhashDark], unique)!.distance).toBeGreaterThan(LOOKALIKE_MAX_DISTANCE);
    }
  });

  it('distinct verified logos are far apart (except the ETH family)', () => {
    for (const a of unique)
      for (const b of unique) {
        if (a === b || a.symbol === b.symbol || (['ETH', 'WETH'].includes(a.symbol) && ['ETH', 'WETH'].includes(b.symbol))) continue;
        expect(closestLogo([a.dhash, a.dhashDark], [b])!.distance, `${a.symbol}/${b.symbol}`).toBeGreaterThan(LOOKALIKE_MAX_DISTANCE);
      }
  });
});
