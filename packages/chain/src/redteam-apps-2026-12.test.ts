/**
 * Red team 2026-12, RT-WEB-02: hostile token metadata. A clone of a
 * well-known symbol written with look-alike letters (Cyrillic, Greek, full-width, mathematical letters) or with
 * invisible characters that the sanitizer did not strip must be treated as an impersonation (blocked), exactly like
 * the plain ASCII copy. Synthetic token address; a stub client stands in for the chain (no network).
 */
import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { readTokenMetadata, sanitizeTokenText, symbolSkeleton } from './anyToken.ts';
import type { ReadClient } from './read.ts';

const T = '0x00000000000000000000000000000000000c0dea' as Address;

function stub(name: string, symbol: string, decimals: number | bigint = 18): ReadClient {
  const client = {
    getBlockNumber: async () => 1n,
    getCode: async () => '0x6080604052' as const,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'name') return name;
      if (functionName === 'symbol') return symbol;
      if (functionName === 'decimals') return decimals;
      if (functionName === 'totalSupply') return 10n ** 27n;
      if (functionName === 'balanceOf') return 0n;
      throw new Error('unexpected ' + functionName);
    },
  };
  return { chain: { id: 4663 } as ReadClient['chain'], client: client as unknown as ReadClient['client'], provider: 'stub' };
}

describe('RT-WEB-02 look-alike clones of well-known symbols', () => {
  const clones: [string, string][] = [
    ['USDС', 'Cyrillic Es in USDC'],
    ['ВTC', 'Cyrillic Ve in BTC'],
    ['WЕTH', 'Cyrillic Ie in WETH'],
    ['USDɢ', 'small capital G in USDG'],
    ['ＵＳＤＧ', 'full-width USDG'],
    ['𝐔𝐒𝐃𝐂', 'mathematical bold USDC'],
    ['US­DC', 'soft hyphen inside USDC'],
    ['USD͏T', 'combining grapheme joiner inside USDT'],
    ['ΕΤΗ', 'Greek ETH'],
    ['DΑI', 'Greek Alpha in DAI'],
    ['U​SDC', 'zero-width space in USDC (stripped, still flagged)'],
  ];
  for (const [sym, what] of clones) {
    it(`${what} is an impersonation`, async () => {
      const m = await readTokenMetadata(stub('Some Token', sym), T);
      expect(m.issues).toContain('impersonates_known_symbol');
    });
  }

  it('ordinary symbols are not flagged', async () => {
    for (const sym of ['PEPE', 'USDX', 'WETH9X', 'MOON', 'CAT']) {
      const m = await readTokenMetadata(stub('Some Token', sym), T);
      expect(m.issues).not.toContain('impersonates_known_symbol');
    }
  });

  it('skeleton folds look-alikes and drops invisible characters', () => {
    expect(symbolSkeleton('UЅDС')).toBe('USDC');
    expect(symbolSkeleton('ＵＳＤＧ')).toBe('USDG');
    expect(symbolSkeleton('us­dc')).toBe('USDC');
  });

  it('the sanitizer strips soft hyphen, CGJ, Hangul fillers, tags and variation selectors and reports them', () => {
    for (const ch of ['­', '͏', 'ᅟ', 'ㅤ', '️', '᠎', '؜', '󠁁']) {
      const r = sanitizeTokenText(`AB${ch}C`);
      expect(r.text).toBe('ABC');
      expect(r.hidden).toBe(true);
    }
  });
});

describe('RT-WEB-02b lying decimals', () => {
  it('decimals above 36 are refused (shown as an issue, never used to scale amounts)', async () => {
    const m = await readTokenMetadata(stub('Big', 'BIG', 255), T);
    expect(m.issues).toContain('odd_decimals');
    expect(m.decimals).toBe(0);
  });
});
