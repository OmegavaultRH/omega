import { describe, expect, it } from 'vitest';
import { lookalikeOf, looseSkeleton, planTokenLogo } from './policy.ts';

const OTHER = '0x1111111111111111111111111111111111111111';

describe('logo plan (anti-impersonation)', () => {
  it('verified addresses get their shipped logo, by address only', () => {
    const p = planTokenLogo({ chainId: 4663, address: '0x5FC5360D0400A0FD4F2AF552ADD042D716F1D168', symbol: 'anything' });
    expect(p.kind).toBe('verified');
    expect(planTokenLogo({ chainId: 4663, address: 'native' }).kind).toBe('verified');
    // Same symbol, other address → never the verified logo.
    expect(planTokenLogo({ chainId: 4663, address: OTHER, symbol: 'USDG', name: 'Global Dollar' }).kind).toBe('lookalike');
    // Same address on another chain is not the same token.
    expect(planTokenLogo({ chainId: 1, address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', symbol: 'X' }).kind).not.toBe('verified');
  });

  it('flags symbols that read like a verified or well-known token (homoglyphs, invisible characters, full-width, digits)', () => {
    for (const s of ['USDG', 'usdg', 'UЅDG', 'ＵＳＤＧ', 'US​DG', 'U5DG', 'WETH', 'W3TH'.replace('3', 'E'), 'ETH', 'cbBTC', 'CBBTC', 'TSLA', 'NVDА', 'PONS', 'P0NS', 'USDC', 'USDT', 'WBTC', 'HOOD']) {
      expect(lookalikeOf(s, 'whatever'), s).not.toBeNull();
    }
    expect(lookalikeOf('OMEGA', 'x')?.reason).toBe('omega');
    expect(lookalikeOf('ΩMEGA', 'x')?.reason).toBe('omega');
    expect(lookalikeOf('XYZ', 'Omega Coin')?.reason).toBe('omega');
  });

  it('flags names that read like a verified token', () => {
    expect(lookalikeOf('ZZZ', 'Tesla')?.resembles).toBe('Tesla');
    expect(lookalikeOf('ZZZ', 'Global Dollar')?.reason).toBe('name_of_verified');
    expect(lookalikeOf('ZZZ', 'Wrapped Ether')?.reason).toBe('name_of_verified');
    expect(lookalikeOf('ZZZ', 'USDC')?.reason).toBe('name_of_verified');
  });

  it('leaves ordinary launchpad tokens alone (they may show a creator picture)', () => {
    for (const [s, n] of [['NEOVAU', 'Neovau'], ['BAPE', 'Bored Ape'], ['vibe', 'vibe'], ['SKALA', 'Skala'], ['PEPE2', 'Pepe Two']]) {
      expect(planTokenLogo({ chainId: 4663, address: OTHER, symbol: s, name: n }).kind, s).toBe('unverified');
    }
  });

  it('trusted registry tokens are never treated as lookalikes', () => {
    expect(planTokenLogo({ chainId: 4663, address: OTHER, symbol: 'OMEGA', name: 'Omega' }, { trusted: true }).kind).toBe('unverified');
  });

  it('looseSkeleton folds digits that pose as letters', () => {
    expect(looseSkeleton('U5DG')).toBe('USDG');
    expect(looseSkeleton('P0N5')).toBe('PONS');
  });
});
