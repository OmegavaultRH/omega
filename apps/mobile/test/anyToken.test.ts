import { describe, expect, it } from 'vitest';
import { assessTokenRisk, type TokenRiskFacts } from '@omega/security';
import type { TokenMetadata } from '@omega/chain';
import { filterTokens, fromMetadata, identicon, mergeTokens, needsCheck, parsePastedAddress, registryTokens, riskAllows, webSwapUrl } from '../src/lib/anyToken';

// Synthetic addresses only.
const NEWT = '0xe2e0000000000000000000000000000000000a11' as const;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const meta = (over: Partial<TokenMetadata> = {}): TokenMetadata => ({ chainId: 4663, address: NEWT, name: 'Newt Test', symbol: 'NEWT', decimals: 18, totalSupply: 10n ** 27n, codeSize: 400, known: false, issues: [], blockNumber: 100n, ...over });
const now = 1_700_000_000_000;
const facts = (over: Partial<TokenRiskFacts> = {}): TokenRiskFacts => ({
  chainId: 4663, address: NEWT, metadata: meta(), privilegedFunctions: [], proxy: { kind: 'none' }, owner: null,
  pools: [{ venue: 'v3', pool: '0xe2e00000000000000000000000000000000b0011', fee: 3000, token: NEWT, base: WETH, liquidity: 10n ** 22n, baseReserve: 50n * 10n ** 18n }],
  firstPool: { venue: 'v3', block: 99n, timestamp: Math.floor(now / 1000) - 7200, id: '0xe2e00000000000000000000000000000000b0011', other: WETH, fee: 3000 },
  extremeFeePools: 0, unknownHookPools: 0, pons: null,
  probe: { route: 'Uniswap v3 0.3%', ethIn: 10n ** 15n, buyOk: true, reportedBuy: 1000n, bought: 1000n, buyTaxBps: 0, transferOk: true, transferTaxBps: 0, sellOk: true, soldFor: 89n * 10n ** 13n, roundTripLossBps: 1100, blockNumber: 100n },
  now, blockNumber: 100n, ...over,
});

describe('phone any-token helpers', () => {
  it('registry tokens are checked; others need the token check', () => {
    const reg = registryTokens();
    expect(reg.map((t) => t.symbol)).toEqual(['USDG', 'WETH']);
    expect(reg.every((t) => !needsCheck(t))).toBe(true);
    const t = fromMetadata(meta(), 'pasted')!;
    expect(t).toMatchObject({ address: NEWT, checked: false, origin: 'pasted' });
    expect(needsCheck(t)).toBe(true);
    expect(fromMetadata(meta({ codeSize: 0, issues: ['no_code'] }), 'pasted')).toBeNull();
    expect(fromMetadata(meta({ address: WETH, symbol: 'FAKE' }), 'recent_pool')!.symbol).toBe('WETH');
  });

  it('paste, search, merge and identicon work by address', () => {
    expect(parsePastedAddress(` ${NEWT} `)).toBe(NEWT);
    expect(parsePastedAddress('0x12')).toBeNull();
    const t = fromMetadata(meta(), 'recent_pool')!;
    expect(mergeTokens([t], [t], registryTokens())).toHaveLength(3);
    expect(filterTokens([t, ...registryTokens()], 'a11').map((x) => x.symbol)).toEqual(['NEWT']);
    const a = identicon(NEWT);
    expect(a).toEqual(identicon(NEWT.toUpperCase().replace('0X', '0x')));
    expect(a.cells).toHaveLength(25);
  });

  it('risk gate: high needs confirmation, blocked never, unfinished never', () => {
    const high = assessTokenRisk(facts());
    expect(high.level).toBe('high');
    expect(riskAllows(high, false).allowed).toBe(false);
    expect(riskAllows(high, true).allowed).toBe(true);
    const trap = assessTokenRisk(facts({ probe: { ...facts().probe!, sellOk: false, soldFor: 0n } }));
    expect(trap.level).toBe('blocked');
    expect(riskAllows(trap, true).allowed).toBe(false);
    expect(riskAllows(undefined, true).allowed).toBe(false);
  });

  it('hands off to the website with addresses and amount only', () => {
    expect(webSwapUrl({ tokenIn: 'native', tokenOut: NEWT, amount: ' 0.25 ' }, 'https://web.example')).toBe(`https://web.example/swap?in=ETH&out=${NEWT}&amount=0.25`);
    expect(webSwapUrl({ tokenIn: 'native', tokenOut: NEWT, amount: '1e18' }, 'https://web.example')).toBe(`https://web.example/swap?in=ETH&out=${NEWT}`);
  });
});
