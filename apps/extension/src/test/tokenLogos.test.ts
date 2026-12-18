/**
 * Token pictures in the extension: verified logos ship in the build output (same origin), the helpers that pick the
 * token for a picture work by address, and the token named by a direct token call is found.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeFunctionData, erc20Abi, maxUint256 } from 'viem';
import { logoFiles, VERIFIED_TOKENS } from '@omega/tokens/list';
import { identicon as shared } from '@omega/tokens/identicon';
import { identicon } from '../ui/lib/anyToken.ts';
import { jobTokens, knownToken, tokenAmountText, tokenCallOf, tokenFromAssetId, EXT_LOGO_BASE, OMEGA_API_BASE } from '../ui/lib/tokenCall.ts';

const root = resolve(import.meta.dirname, '../..');
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const SPENDER = '0xde00000000000000000000000000000000000ae1';
const TOKEN = '0xe2e0000000000000000000000000000000000a11';

describe('verified logos ship inside the extension', () => {
  const sums = (f: string) =>
    new Map(
      readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.split('  ') as [string, string])
        .map(([h, p]) => [p, h]),
    );
  for (const name of ['dist.SHA256SUMS', 'dist-firefox.SHA256SUMS']) {
    it.skipIf(!existsSync(join(root, name)))(`${name}: every logo file is in the build output under token-logos/, byte-identical`, () => {
      const list = sums(join(root, name));
      for (const f of logoFiles()) {
        const t = VERIFIED_TOKENS.find((x) => x.file === f)!;
        expect(list.get(`token-logos/${f}`), f).toBe(t.sha256);
      }
      // Nothing else lands in token-logos/ (only the pinned, content-addressed files).
      expect([...list.keys()].filter((p) => p.startsWith('token-logos/')).sort()).toEqual(logoFiles().map((f) => `token-logos/${f}`));
    });
  }
  it('the build emits them with the shared plugin, and pages serve them from /token-logos/', () => {
    expect(readFileSync(join(root, 'scripts/build.mjs'), 'utf8')).toMatch(/plugins: \[wcSwap, react\(\), tokenLogosPlugin\(\)\]/);
    expect(EXT_LOGO_BASE).toBe('/token-logos/');
    expect(OMEGA_API_BASE).toBe('https://api.omegavault.tech');
  });
  it('the extension UI never points an image at a remote host', () => {
    const files = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n)) : /\.(tsx?|css|html)$/.test(n) ? [join(d, n)] : []));
    const hits = [...files(join(root, 'src/ui')), ...['popup.html', 'sidepanel.html', 'dashboard.html', 'onboarding.html'].map((f) => join(root, f))].filter((f) => /<img[^>]*src=["']https?:|url\(["']?https?:/i.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});

describe('which token a picture is for (by address, never by symbol)', () => {
  it('registry tokens are trusted; verified-list tokens are known; lookups are by exact chain + address', () => {
    expect(knownToken(4663, USDG)).toMatchObject({ symbol: 'USDG', trusted: true, decimals: 6 });
    expect(knownToken(4663, 'native')).toMatchObject({ symbol: 'ETH', trusted: true });
    expect(knownToken(4663, '0xcec185eb182c47d1ba1efc84e6959e18cd620be4')).toMatchObject({ symbol: 'cbBTC', trusted: false });
    expect(knownToken(4663, TOKEN)).toBeNull();
    expect(knownToken(1, USDG)).toBeNull();
  });
  it('job asset ids → tokens; a swap adds the token it buys', () => {
    expect(tokenFromAssetId('4663:native')).toMatchObject({ chainId: 4663, address: 'native', symbol: 'ETH' });
    expect(tokenFromAssetId(`4663:${TOKEN.toUpperCase().replace('0X', '0x')}`)).toEqual({ chainId: 4663, address: TOKEN, trusted: false });
    expect(tokenFromAssetId('eth')).toBeNull();
    expect(jobTokens({ assetId: '4663:native' }, { assetOut: `4663:${USDG}` }).map((t) => t.symbol)).toEqual(['ETH', 'USDG']);
    expect(jobTokens({ assetId: `4663:${USDG}` }, { assetOut: `4663:${USDG}` })).toHaveLength(1);
  });
  it('the identicon is the shared one (same output as before)', () => {
    for (const a of [USDG, TOKEN, 'native']) expect(identicon(a)).toEqual(shared(a));
  });
});

describe('token calls in approval windows', () => {
  it('approve / transfer / transferFrom / increaseAllowance name the token (tx.to)', () => {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, maxUint256] });
    expect(tokenCallOf({ to: USDG, data: approve })).toEqual({ action: 'approve', token: USDG, spender: SPENDER, amount: maxUint256 });
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SPENDER, 1_500_000n] });
    expect(tokenCallOf({ to: USDG.toUpperCase().replace('0X', '0x'), data: transfer })).toMatchObject({ action: 'transfer', token: USDG, to: SPENDER, amount: 1_500_000n });
    const from = encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [SPENDER, SPENDER, 7n] });
    expect(tokenCallOf({ to: USDG, data: from })).toMatchObject({ action: 'transferFrom', amount: 7n });
    const inc = `0x39509351${SPENDER.slice(2).padStart(64, '0')}${(5n).toString(16).padStart(64, '0')}`;
    expect(tokenCallOf({ to: USDG, data: inc })).toMatchObject({ action: 'increaseAllowance', spender: SPENDER, amount: 5n });
  });
  it('anything else is not a token call', () => {
    expect(tokenCallOf({ to: USDG, data: '0x' })).toBeNull();
    expect(tokenCallOf({ to: USDG, data: '0xdeadbeef' })).toBeNull();
    expect(tokenCallOf({ to: null, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 1n] }) })).toBeNull();
    expect(tokenCallOf({ to: USDG, data: '0x095ea7b3' })).toBeNull();
  });
  it('amounts: unlimited, decimals with symbol, base units when decimals are unknown', () => {
    expect(tokenAmountText(maxUint256, 6, 'USDG')).toMatch(/^Unlimited/);
    expect(tokenAmountText(1_500_000n, 6, 'USDG')).toBe('1.5 USDG');
    expect(tokenAmountText(1_234_000_000n, 6, undefined)).toBe('1,234');
    expect(tokenAmountText(42n, undefined, 'X')).toBe('42 base units');
  });
});
