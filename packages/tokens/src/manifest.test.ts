import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { KNOWN_TOKENS } from '@omega/chain';
import { MANIFEST_SOURCES, VERIFIED_TOKENS, logoFiles, verifiedLogoUrl, verifiedToken } from './list.ts';
import { KEPT_PNG_CHUNKS, logoDhashes, pngChunkTypes } from './normalize.ts';

const dir = fileURLToPath(new URL('../logos/', import.meta.url));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('verified token list integrity', () => {
  it('has one entry per (chain, address), lower-case addresses, sane fields', () => {
    const keys = VERIFIED_TOKENS.map((t) => `${t.chainId}:${t.address}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const t of VERIFIED_TOKENS) {
      expect(t.address === 'native' || /^0x[0-9a-f]{40}$/.test(t.address), t.symbol).toBe(true);
      expect([1, 4663]).toContain(t.chainId);
      expect(t.symbol).toMatch(/^[A-Za-z0-9]{1,10}$/);
      expect(t.name.length).toBeGreaterThan(1);
      expect(t.decimals).toBeGreaterThanOrEqual(0);
      expect(t.decimals).toBeLessThanOrEqual(18);
      expect(t.file).toMatch(/^[0-9a-f]{16}\.png$/);
      expect(t.file.slice(0, 16)).toBe(t.sha256.slice(0, 16));
      expect(t.source.url).toMatch(/^https:\/\//);
      expect(t.source.via.length).toBeGreaterThan(5);
      expect(t.license.length).toBeGreaterThan(20);
      expect(t.checkedOnChain.chainId).toBe(t.chainId);
      if (t.address !== 'native') expect(t.checkedOnChain.symbol).toBe(t.symbol);
    }
    expect(MANIFEST_SOURCES.uniswapList.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('covers the tokens the apps already treat as known, and the bridge tokens on Ethereum', () => {
    for (const t of KNOWN_TOKENS[4663] ?? []) expect(verifiedToken(4663, t.address), t.symbol).not.toBeNull();
    for (const [c, a] of [[4663, 'native'], [1, 'native'], [1, '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'], [1, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48']] as const) expect(verifiedToken(c, a)).not.toBeNull();
    // Lookup is by address only: case-insensitive, never by symbol.
    expect(verifiedToken(4663, '0x5FC5360D0400A0FD4F2AF552ADD042D716F1D168')?.symbol).toBe('USDG');
    expect(verifiedToken(4663, '0x0000000000000000000000000000000000000001')).toBeNull();
  });

  it('stores exactly the referenced files, each matching its sha256', () => {
    const onDisk = readdirSync(dir).sort();
    expect(onDisk).toEqual(logoFiles());
    for (const t of VERIFIED_TOKENS) {
      const b = readFileSync(dir + t.file);
      expect(sha(b), t.file).toBe(t.sha256);
      expect(b.length).toBe(t.bytes);
    }
  });

  it('every logo is a 128×128 PNG with no ancillary chunks (no metadata, no SVG)', async () => {
    let total = 0;
    for (const f of logoFiles()) {
      const b = readFileSync(dir + f);
      total += b.length;
      expect(b.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      for (const c of pngChunkTypes(b)) expect(KEPT_PNG_CHUNKS as readonly string[]).toContain(c);
      const m = await sharp(b).metadata();
      expect([m.format, m.width, m.height]).toEqual(['png', 128, 128]);
      expect(b.length).toBeLessThan(32 * 1024);
    }
    expect(total).toBeLessThan(256 * 1024);
  });

  it('recorded dHashes match the stored files', async () => {
    for (const f of logoFiles()) {
      const t = VERIFIED_TOKENS.find((x) => x.file === f)!;
      expect(await logoDhashes(sharp, readFileSync(dir + f))).toEqual([t.dhash, t.dhashDark]);
    }
  });

  it('serves from the app origin path', () => {
    const t = verifiedToken(4663, 'native')!;
    expect(verifiedLogoUrl(t)).toBe(`/token-logos/${t.file}`);
    expect(verifiedLogoUrl(t, 'token-logos')).toBe(`token-logos/${t.file}`);
  });
});
