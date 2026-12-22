import { describe, expect, it } from 'vitest';
import { orderWalletTokens, type BridgeTok } from './TokenPicker.tsx';

const tok = (address: string, symbol: string, decimals = 18): BridgeTok => ({ address: address.toLowerCase() as `0x${string}`, symbol, name: symbol, decimals, balance: 1n });

describe('wallet tokens in the picker (nothing typed)', () => {
  it('puts the real USDG above airdropped USDG fakes, and marks the fakes as look-alikes', () => {
    // The holdings index answers in address order: the fakes come first.
    const held = [
      tok('0x0002e1f78217D5430948C5bE3dAC1BA2BAb88a91', 'USDG'),
      tok('0x38732B051F9E16F42B8A1817884Ae46525d9EC26', '$USDG'),
      tok('0x3C13973De164d819b58D57c51F1A81999b7DD66c', 'WETH'),
      tok('0x047d4C0be17188892D57b10a1d90E90E5F3dA220', 'PAID'),
      tok('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', 'USDG', 6),
    ];
    const out = orderWalletTokens(4663, held);
    expect(out[0]).toMatchObject({ address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', verified: true });
    expect(out[1]).toMatchObject({ symbol: 'PAID' });
    expect(out[1]!.lookalike).toBeUndefined();
    expect(out.slice(2).map((t) => [t.symbol, t.lookalike])).toEqual([['USDG', true], ['$USDG', true], ['WETH', true]]);
  });
  it('keeps ETH first and the order of everything else', () => {
    const eth: BridgeTok = { address: 'native', symbol: 'ETH', decimals: 18, balance: 5n };
    const out = orderWalletTokens(4663, [tok('0x00000000000000000000000000000000000000a1', 'AAA'), eth, tok('0x00000000000000000000000000000000000000a2', 'BBB')]);
    expect(out.map((t) => t.symbol)).toEqual(['ETH', 'AAA', 'BBB']);
  });
});

describe('WEB-B3 look-alikes on Base and disguised tickers', () => {
  it('on Base the real USDC is pinned first and marked verified even when the search missed it; fakes are look-alikes', async () => {
    const { rankSearch } = await import('./TokenPicker.tsx');
    const fake = '0x00000000000000000000000000000000000f4ce1' as `0x${string}`;
    // Before the fix: no real USDC in the list and the fake only "unverified".
    const out = rankSearch(8453, 'usdc', [{ address: fake, symbol: 'USDC', decimals: 6, verified: false }]);
    expect(out[0]).toMatchObject({ address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', verified: true });
    expect(out.find((t) => t.address === fake)?.lookalike).toBe(true);
  });

  it('zero-width, homoglyph and fullwidth copies of a ticker are look-alikes', async () => {
    const { tickerKey } = await import('./TokenPicker.tsx');
    for (const s of ['USDG\u200b', 'USD\u0421', 'ＵＳＤＧ', '$U\u200dSDG', 'usdg ']) expect(tickerKey(s), JSON.stringify(s)).toBe(s.includes('\u0421') ? 'usdc' : 'usdg');
    const out = orderWalletTokens(4663, [tok('0x00000000000000000000000000000000000000b1', 'USDG\u200b', 6), tok('0x00000000000000000000000000000000000000b2', 'WΕTH')]);
    expect(out.map((t) => t.lookalike)).toEqual([true, true]);
    const base = orderWalletTokens(8453, [tok('0x00000000000000000000000000000000000000b3', 'USD\u0421', 6), tok('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', 6)]);
    expect(base[0]).toMatchObject({ symbol: 'USDC', verified: true });
    expect(base[1]!.lookalike).toBe(true);
  });
});
