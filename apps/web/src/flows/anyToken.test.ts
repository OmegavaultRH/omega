import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { encodeV3Path, type AnyTokenRoute, type ReadClient, type TokenMetadata } from '@omega/chain';
import { assessTokenRisk, type TokenRiskFacts } from '@omega/security';
import { AssetSchema, QuoteSchema, type Asset } from '@omega/domain';

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return {
    ...real,
    quoteAnyTokenRoute: vi.fn(),
    estimateFees: vi.fn(async () => ({ maxFeePerGas: 20_000_000n })),
    readUniversalFeeBps: vi.fn(async () => 30),
    resolveOmegaFee: vi.fn(async () => ({ product: 'SWAP_STANDARD', deployed: true, bps: 30, table: {} })),
    checkUniversalRoute: vi.fn(),
    checkRouteTwap: vi.fn(real.checkRouteTwap),
    // Mainnet today (2026-12-15): the adapter is deployed, its venues wait out the 2-day timelock until 17 Dec 17:27 UTC.
    readUniversalVenueStatus: vi.fn(async () => ({ venue: '0xcaf681a66d020601342297493863e78c959e5cb2', kind: 0, enabled: false, opensAt: 1797528443 })),
  };
});
import * as chain from '@omega/chain';
import {
  ANY_TOKEN_TEXT,
  assetFromMetadata,
  duplicateSymbols,
  fetchAnyTokenQuote,
  filterPickerTokens,
  fetchTokenSearch,
  listedPickerTokens, registryPickerTokens,
  matchRank,
  parseTokenSearch,
  tokenSearchUrl,
  identicon,
  mergePickerTokens,
  needsRiskCheck,
  parsePastedAddress,
  parseSwapLink,
  pathFromCalldata,
  planDirectSwap,
  planOmegaSwap,
  priceOnlyReason,
  riskGate,
  routeMode,
  swapDeepLink,
  usesAnyTokenRoute,
  type AnyTokenQuote,
  type PickerToken,
} from './anyToken.ts';
import { TOKENS_4663 } from './tokens.ts';

// Synthetic addresses only.
const USER = '0x000000000000000000000000000000000000e2e1' as const;
const NEWT = '0xe2e0000000000000000000000000000000000a11' as const;
const OTHER = '0xe2e0000000000000000000000000000000000c33' as const;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const WETH_A = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const [ETH, WETH, USDG] = TOKENS_4663 as [Asset, Asset, Asset];

const meta = (over: Partial<TokenMetadata> = {}): TokenMetadata => ({ chainId: 4663, address: NEWT, name: 'Newt Test', symbol: 'NEWT', decimals: 18, totalSupply: 10n ** 27n, codeSize: 400, known: false, issues: [], blockNumber: 100n, ...over });
const NEWT_ASSET = assetFromMetadata(meta())!;

const rc = { chain: { id: 4663, nativeCurrency: { symbol: 'ETH', decimals: 18 } }, client: {}, provider: 'rpc.synthetic' } as unknown as ReadClient;

function route(over: Partial<AnyTokenRoute> = {}): AnyTokenRoute {
  const path = encodeV3Path([WETH_A, NEWT], [3000]);
  return { legs: [], legLabels: ['Uniswap v3 0.3%'], feeSide: 'input', feeToken: WETH_A, feeBps: 0, feeAmount: 0n, expectedOut: 1_000_000n * 10n ** 15n, minAmountOut: 995_000n * 10n ** 15n, blockNumber: 1234n, venues: ['uniswap-v3'], executable: true, v3Only: true, directV3Path: path, candidatesTried: 3, priceImpactBps: null, ...over };
}

function facts(over: Partial<TokenRiskFacts> = {}): TokenRiskFacts {
  const now = 1_700_000_000_000;
  return {
    chainId: 4663,
    address: NEWT,
    metadata: meta(),
    privilegedFunctions: [],
    proxy: { kind: 'none' },
    owner: null,
    pools: [{ venue: 'v3', pool: '0xe2e00000000000000000000000000000000b0011', fee: 3000, token: NEWT, base: WETH_A, liquidity: 10n ** 22n, baseReserve: 50n * 10n ** 18n }],
    firstPool: { venue: 'v3', block: 99n, timestamp: Math.floor(now / 1000) - 30 * 86_400, id: '0xe2e00000000000000000000000000000000b0011', other: WETH_A, fee: 3000 },
    extremeFeePools: 0,
    unknownHookPools: 0,
    pons: null,
    probe: { route: 'Uniswap v3 0.3%', ethIn: 10n ** 15n, buyOk: true, reportedBuy: 1000n, bought: 1000n, buyTaxBps: 0, transferOk: true, transferTaxBps: 0, sellOk: true, soldFor: 89n * 10n ** 13n, roundTripLossBps: 1100, blockNumber: 100n },
    now,
    blockNumber: 100n,
    ...over,
  };
}

describe('any-token identity', () => {
  it('identicon is deterministic, mirrored, and differs between addresses', () => {
    const a = identicon(NEWT);
    expect(identicon(NEWT.toUpperCase().replace('0X', '0x'))).toEqual(a);
    expect(a.cells).toHaveLength(25);
    for (let r = 0; r < 5; r++) {
      expect(a.cells[r * 5]).toBe(a.cells[r * 5 + 4]);
      expect(a.cells[r * 5 + 1]).toBe(a.cells[r * 5 + 3]);
    }
    expect(identicon(OTHER)).not.toEqual(a);
  });

  it('parses only a full pasted address', () => {
    expect(parsePastedAddress(`  ${NEWT.toUpperCase().replace('0X', '0x')} `)).toBe(NEWT);
    expect(parsePastedAddress('0xe2e0')).toBeNull();
    expect(parsePastedAddress('NEWT')).toBeNull();
    expect(parsePastedAddress(`${NEWT}00`)).toBeNull();
  });

  it('builds an unverified asset from chain metadata; no contract = not a token; registry keeps its entry', () => {
    expect(NEWT_ASSET).toMatchObject({ address: NEWT, symbol: 'NEWT', verification: 'unverified', standard: 'erc20', decimals: 18 });
    expect(NEWT_ASSET.verificationSource).toMatch(/onchain-read/);
    expect(assetFromMetadata(meta({ codeSize: 0, issues: ['no_code'] }))).toBeNull();
    expect(assetFromMetadata(meta({ address: USDG.address as `0x${string}`, symbol: 'FAKE' }))).toBe(USDG);
    expect(assetFromMetadata(meta({ symbol: '' }))!.symbol).toBe('Unnamed');
  });

  it('only non-registry tokens need the check and the any-token route', () => {
    expect(needsRiskCheck(ETH)).toBe(false);
    expect(needsRiskCheck(USDG)).toBe(false);
    expect(needsRiskCheck(NEWT_ASSET)).toBe(true);
    expect(usesAnyTokenRoute(ETH, USDG)).toBe(false);
    expect(usesAnyTokenRoute(ETH, NEWT_ASSET)).toBe(true);
    // A token that merely claims "verified" but is not in the registry still gets checked.
    expect(needsRiskCheck(AssetSchema.parse({ ...NEWT_ASSET, verification: 'verified' }))).toBe(true);
  });

  it('search, merge and same-name detection work by address', () => {
    const copy = assetFromMetadata(meta({ address: OTHER }))!;
    const list: PickerToken[] = mergePickerTokens(
      [{ asset: NEWT_ASSET, origin: 'pasted', issues: [] }],
      [{ asset: NEWT_ASSET, origin: 'recent_pool', issues: [] }, { asset: copy, origin: 'recent_pool', issues: [] }],
    );
    expect(list).toHaveLength(2);
    expect(list[0]!.origin).toBe('pasted');
    expect(duplicateSymbols(list).has('NEWT')).toBe(true);
    expect(filterPickerTokens(list, 'c33').map((t) => t.asset.address)).toEqual([OTHER]);
    expect(filterPickerTokens(list, 'newt')).toHaveLength(2);
  });

  it('LOCK (HoodLock) is a verified registry token and found by ticker, name and address, exact ticker first', () => {
    const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94';
    const listed = listedPickerTokens(4663);
    const lock = registryPickerTokens().find((t) => t.asset.address === LOCK)!;
    expect(lock).toBeTruthy();
    expect(lock.asset).toMatchObject({ symbol: 'LOCK', name: 'HoodLock', decimals: 18, verification: 'verified' });
    expect(needsRiskCheck(lock.asset)).toBe(false);
    // Registry tokens (WETH, USDG, LOCK) are not duplicated as listed rows.
    expect(listed.some((t) => t.asset.symbol === 'WETH' || t.asset.symbol === 'USDG' || t.asset.address === LOCK)).toBe(false);
    expect(listedPickerTokens(4663, 'stock').map((t) => t.asset.symbol)).toContain('TSLA');
    expect(listedPickerTokens(4663, 'stock').some((t) => t.asset.address === LOCK)).toBe(false);
    const fake = { asset: AssetSchema.parse({ ...NEWT_ASSET, address: OTHER, symbol: 'LOCKDOWN', name: 'Lockdown' }), origin: 'recent_pool' as const, issues: [] };
    const blk = { asset: AssetSchema.parse({ ...NEWT_ASSET, symbol: 'BLK', name: 'Block lock' }), origin: 'recent_pool' as const, issues: [] };
    const all = mergePickerTokens([blk, fake], [lock, ...listed]);
    for (const q of ['lock', 'LOCK', ' Lock ', '$lock']) expect(filterPickerTokens(all, q).map((t) => t.asset.symbol)).toEqual(['LOCK', 'LOCKDOWN', 'BLK']);
    expect(filterPickerTokens(all, 'hoodlock')[0]!.asset.address).toBe(LOCK);
    expect(filterPickerTokens(all, 'hood')[0]!.asset.address).toBe(LOCK);
    expect(filterPickerTokens(all, 'd5bf43')[0]!.asset.address).toBe(LOCK);
    expect(filterPickerTokens(all, 'tsla').map((t) => t.asset.symbol)).toEqual(['TSLA']);
  });

  it('match rank: ticker exact < ticker prefix < name exact < name/word prefix < contains < address', () => {
    const t = (symbol: string, name: string, address = NEWT) => ({ symbol, name, address });
    expect(matchRank(t('PONS', 'Pons'), 'pons')).toBe(0);
    expect(matchRank(t('PONSX', 'x'), 'pons')).toBe(1);
    expect(matchRank(t('P', 'Pons'), 'pons')).toBe(2);
    expect(matchRank(t('P', 'Pons family'), 'pons')).toBe(3);
    expect(matchRank(t('P', 'The pons token'), 'pons')).toBe(3);
    expect(matchRank(t('XPONS', 'x'), 'pons')).toBe(4);
    expect(matchRank(t('X', 'Y'), 'a11')).toBe(5);
    expect(matchRank(t('X', 'Y'), 'zzz')).toBeNull();
  });

  it('API token search: url, strict parsing, 404 = nothing found', async () => {
    expect(tokenSearchUrl('https://api.omegavault.tech/v1/', 4663, ' lock ')).toBe('https://api.omegavault.tech/v1/tokens/search?chain=4663&q=lock&limit=20');
    const rows = parseTokenSearch(
      {
        items: [
          { address: NEWT.toUpperCase().replace('0X', '0x'), symbol: 'NEWT', name: 'New token', decimals: 18, sources: ['pons-v3'] },
          { address: '0x123', symbol: 'BAD', name: 'bad', decimals: 18 },
          { address: OTHER, symbol: '', name: 'no symbol', decimals: 18 },
          { address: OTHER, symbol: 'X', name: 'x', decimals: 300 },
          { address: OTHER, symbol: 'Y'.repeat(80), name: 'N'.repeat(300), decimals: 9 },
          { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', symbol: 'USDG', name: 'fake name', decimals: 6 },
        ],
      },
      4663,
    );
    expect(rows.map((r) => [r.origin, r.asset.symbol.length, r.asset.verification])).toEqual([
      ['search', 4, 'unverified'],
      ['search', 32, 'unverified'],
      ['registry', 4, 'verified'],
    ]);
    expect(rows[0]!.asset.address).toBe(NEWT);
    expect(rows[1]!.asset.name).toHaveLength(100);
    // The registry entry wins over whatever text the API sent for that address.
    expect(rows[2]!.asset.name).not.toBe('fake name');
    expect(parseTokenSearch(null, 4663)).toEqual([]);
    expect(await fetchTokenSearch('https://api.x', 4663, 'lock', async () => ({ status: 404, json: async () => ({}) }))).toEqual([]);
    await expect(fetchTokenSearch('https://api.x', 4663, 'lock', async () => ({ status: 500, json: async () => ({}) }))).rejects.toThrow();
    const f = vi.fn(async (_u: string, _i?: unknown) => ({ status: 200, json: async () => ({ items: [{ address: NEWT, symbol: 'NEWT', name: 'New', decimals: 18 }] }) }));
    expect((await fetchTokenSearch('https://api.x', 4663, 'ne', f)).map((r) => r.asset.symbol)).toEqual(['NEWT']);
    expect(f.mock.calls[0]![1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
  });

  it('deep link round trip; bad values are dropped', () => {
    const url = swapDeepLink('https://app.example', { tokenIn: 'native', tokenOut: NEWT, amount: '0.5' });
    expect(url).toBe(`https://app.example/swap?in=ETH&out=${NEWT}&amount=0.5`);
    expect(parseSwapLink(new URL(url).search)).toEqual({ tokenIn: 'native', tokenOut: NEWT, amount: '0.5' });
    expect(parseSwapLink('?in=0x123&out=ETH&amount=1e18')).toEqual({ tokenOut: 'native' });
    expect(parseSwapLink(`?out=${NEWT}&amount=-1`)).toEqual({ tokenOut: NEWT });
  });

  it('deep link with ETH out (USDG → ETH)', () => {
    const USDG = TOKENS_4663.find((t) => t.symbol === 'USDG')!.address as `0x${string}`;
    const url = swapDeepLink('https://app.example', { tokenIn: USDG, tokenOut: 'native', amount: '25' });
    expect(url).toBe(`https://app.example/swap?in=${USDG.toLowerCase()}&out=ETH&amount=25`);
    expect(parseSwapLink(new URL(url).search)).toEqual({ tokenIn: USDG.toLowerCase(), tokenOut: 'native', amount: '25' });
    expect(parseSwapLink('?out=eth')).toEqual({ tokenOut: 'native' });
    // The same token on both sides: the output is dropped.
    expect(parseSwapLink('?in=ETH&out=ETH')).toEqual({ tokenIn: 'native' });
  });
});

describe('token check gate', () => {
  it('known/low/caution pass; high needs the checkbox; blocked never; unfinished never', () => {
    const old = assessTokenRisk(facts());
    expect(old.level).toBe('caution');
    expect(riskGate([{ asset: NEWT_ASSET, report: old, loading: false }], new Set()).allowed).toBe(true);

    const fresh = assessTokenRisk(facts({ firstPool: { ...facts().firstPool!, timestamp: Math.floor(facts().now / 1000) - 7200 } }));
    expect(fresh.level).toBe('high');
    expect(fresh.headline).toMatch(/brand new/);
    expect(riskGate([{ asset: NEWT_ASSET, report: fresh, loading: false }], new Set())).toMatchObject({ allowed: false });
    expect(riskGate([{ asset: NEWT_ASSET, report: fresh, loading: false }], new Set([NEWT])).allowed).toBe(true);

    const trap = assessTokenRisk(facts({ probe: { ...facts().probe!, sellOk: false, soldFor: 0n } }));
    expect(trap.level).toBe('blocked');
    const g = riskGate([{ asset: NEWT_ASSET, report: trap, loading: false }], new Set([NEWT]));
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/could not sell/);

    expect(riskGate([{ asset: NEWT_ASSET, loading: true }], new Set()).reason).toBe(ANY_TOKEN_TEXT.riskNotDone);
    expect(riskGate([{ asset: NEWT_ASSET, loading: false, error: 'timeout' }], new Set()).allowed).toBe(false);
    expect(riskGate([], new Set()).allowed).toBe(true);
  });
});

describe('any-token quote and direct plan', () => {
  beforeEach(() => vi.mocked(chain.quoteAnyTokenRoute).mockReset());

  it('attaches the 30-minute average-price check of the route (round 4) and never fails the quote on it', async () => {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValue(route());
    const pushed = chain.summarizeTwap([{ pool: '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a', tokenIn: WETH_A, tokenOut: NEWT, fee: 3000, status: 'warn', thresholdBps: 500, windowSeconds: 1800, deviationBps: 900, userDeviationBps: -900, againstUser: true }], 0);
    vi.mocked(chain.checkRouteTwap).mockResolvedValueOnce(pushed);
    const r = await fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_700_000_000_000 });
    expect(r.data.twap.status).toBe('warn');
    expect(r.data.twap.needsConfirm).toBe(true);
    expect(chain.twapWarningText(r.data.twap)!.body).toContain('9.0% worse for you than its 30-minute average');
    expect(vi.mocked(chain.checkRouteTwap).mock.calls.at(-1)![2]).toEqual({ blockNumber: 1234n });
    vi.mocked(chain.checkRouteTwap).mockRejectedValueOnce(new Error('rpc down'));
    const u = await fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_700_000_000_000 });
    expect(u.data.twap.status).not.toBe('ok');
  });

  it('a venue still waiting for its timelock: v3 routes go direct with the opening time', async () => {
    expect(chain.UNIVERSAL_ADAPTER_DEPLOYMENTS[4663]?.toLowerCase()).toBe('0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b');
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValue(route());
    const r = await fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_700_000_000_000 });
    expect(r.data.mode).toBe('direct');
    expect(r.data.omegaOpensAt).toBe(1797528443);
    expect(r.data.adapter).toBeUndefined();
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls.at(-1)![1].feeBps).toBe(0);
    expect(r.data.quote.limitations.join(' ')).toContain('switches on after 17 Dec 2026, 17:27 UTC');
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValue(route({ v3Only: false, directV3Path: undefined, venues: ['uniswap-v4'] }));
    const q = await fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_700_000_000_000 });
    expect(q.data.mode).toBe('quote_only');
    expect(q.data.priceOnlyReason).toContain('switches on after 17 Dec 2026, 17:27 UTC');
  });

  it('routes all-v3 paths straight to SwapRouter02 with no Omega fee; v4 legs are price-only', () => {
    expect(routeMode(route())).toBe('direct');
    expect(routeMode(route({ v3Only: false }))).toBe('quote_only');
    expect(routeMode({ v3Only: true })).toBe('quote_only');
  });

  it('quotes with fee 0, maps ETH to WETH, and marks the mode', async () => {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route());
    const r = await fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_000_000 });
    const req = vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1];
    expect(req).toMatchObject({ tokenIn: WETH_A, tokenOut: NEWT, feeBps: 0, slippageBps: 50 });
    expect(r.data.mode).toBe('direct');
    expect(r.data.wouldBeFeeBps).toBe(0);
    expect(r.data.quote.fees.find((f) => f.kind === 'omega')!.amount).toBe(0n);
    expect(r.data.quote.limitations).toContain(ANY_TOKEN_TEXT.noOmegaFee);
    expect(r.data.quote.approval).toBeUndefined();
    expect(QuoteSchema.safeParse({ ...r.data.quote, amountIn: r.data.quote.amountIn.toString(), expectedAmountOut: r.data.quote.expectedAmountOut.toString(), minimumReceived: r.data.quote.minimumReceived.toString(), fees: r.data.quote.fees.map((f) => ({ ...f, amount: f.amount.toString() })), approval: undefined }).success).toBe(true);

    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(route({ v3Only: false, directV3Path: undefined, legLabels: ['Uniswap v4 ETH 1%'] }));
    const v4 = await fetchAnyTokenQuote(rc, { tokenIn: NEWT_ASSET, tokenOut: USDG, amountIn: 10n ** 18n, recipient: null, slippageBps: 50, now: 1_000_000 });
    expect(v4.data.mode).toBe('quote_only');
    expect(v4.data.wouldBeFeeBps).toBe(30);
    expect(v4.data.readOnly).toBe(true);
    expect(v4.data.quote.limitations.some((l) => l.includes(ANY_TOKEN_TEXT.quoteOnly))).toBe(true);
    expect(v4.data.priceOnlyReason).toMatch(/Uniswap v3/);
    expect(v4.data.quote.approval).toMatchObject({ spender: ROUTER, amount: 10n ** 18n });
  });

  it('refuses the same token and bad slippage before any network call', async () => {
    await expect(fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: WETH, amountIn: 1n, recipient: USER, slippageBps: 50 })).rejects.toThrow(/different tokens/);
    await expect(fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 1n, recipient: USER, slippageBps: 0 })).rejects.toThrow(/Slippage/);
    expect(chain.quoteAnyTokenRoute).not.toHaveBeenCalled();
  });

  async function q(tokenIn: Asset, tokenOut: Asset, r = route(), recipient: `0x${string}` = USER): Promise<AnyTokenQuote> {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(r);
    return (await fetchAnyTokenQuote(rc, { tokenIn, tokenOut, amountIn: 10n ** 15n, recipient, slippageBps: 50, now: 1_000_000 })).data;
  }

  it('ETH → token: one exactInput call, ETH value, every cross-check passes', async () => {
    const plan = planDirectSwap(await q(ETH, NEWT_ASSET), USER, undefined, 1_001_000);
    expect(plan.steps.map((s) => s.id)).toEqual(['swap']);
    expect(plan.consistent).toBe(true);
    const s = plan.steps[0]!;
    expect(s.tx).toMatchObject({ to: ROUTER, value: 10n ** 15n, chainId: 4663 });
    expect(s.tx.data.startsWith('0x5ae401dc')).toBe(true);
    expect(pathFromCalldata(s.tx.data)).toEqual({ tokens: [WETH_A, NEWT], fees: [3000] });
    expect(s.checks.map((c) => c.label)).toEqual([
      'Calls the verified Uniswap SwapRouter02',
      'You are the recipient',
      'Amount in matches the quote',
      'Minimum received matches the quote',
      'Deadline equals the quote expiry',
      'Sends ETH only when ETH is the input',
      'Route starts with what you pay and ends with what you get',
    ]);
    expect(s.material).toMatchObject({ to: ROUTER, recipient: USER, amountRaw: (10n ** 15n).toString(), providerId: 'uniswap-v3-path' });
  });

  it('token → token: exact approval first (never unlimited), no ETH value', async () => {
    const r = route({ directV3Path: encodeV3Path([NEWT, WETH_A, USDG.address as `0x${string}`], [3000, 500]) });
    const plan = planDirectSwap(await q(NEWT_ASSET, USDG, r), USER, 0n, 1_001_000);
    expect(plan.steps.map((s) => s.id)).toEqual(['approve', 'swap']);
    expect(plan.consistent).toBe(true);
    const approve = plan.steps[0]!;
    expect(approve.tx.to).toBe(NEWT);
    const d = decodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), data: approve.tx.data });
    expect(String(d.args[0]).toLowerCase()).toBe(ROUTER);
    expect(d.args[1]).toBe(10n ** 15n);
    expect(plan.steps[1]!.tx.value).toBe(0n);
    expect(planDirectSwap(await q(NEWT_ASSET, USDG, r), USER, 10n ** 15n, 1_001_000).steps.map((s) => s.id)).toEqual(['swap']);
  });

  it('a path that does not end in the token you asked for fails the cross-check', async () => {
    const wrong = route({ directV3Path: encodeV3Path([WETH_A, OTHER], [3000]) });
    const plan = planDirectSwap(await q(ETH, NEWT_ASSET, wrong), USER, undefined, 1_001_000);
    expect(plan.consistent).toBe(false);
    expect(plan.steps[0]!.checks.find((c) => c.label.startsWith('Route starts'))!.ok).toBe(false);
  });

  it('refuses quote-only routes and a different account', async () => {
    await expect(async () => planDirectSwap(await q(ETH, NEWT_ASSET, route({ v3Only: false, directV3Path: undefined })), USER, undefined, 1_001_000)).rejects.toThrow(ANY_TOKEN_TEXT.quoteOnly);
    await expect(async () => planDirectSwap(await q(ETH, NEWT_ASSET), '0x000000000000000000000000000000000000e2e2', undefined, 1_001_000)).rejects.toThrow(/recipient/);
  });

  it('token → plain ETH: the router keeps the WETH and unwrapWETH9 pays at least the minimum to you, in one transaction', async () => {
    const r = route({ directV3Path: encodeV3Path([NEWT, WETH_A], [3000]) });
    const quote = await q(NEWT_ASSET, ETH, r);
    expect(quote.quote.tokenOut.address).toBe('native');
    expect(quote.quote.limitations).toContain(ANY_TOKEN_TEXT.unwrapInline);
    const plan = planDirectSwap(quote, USER, 10n ** 15n, 1_001_000);
    expect(plan.consistent).toBe(true);
    const s = plan.steps[0]!;
    expect(s.tx.value).toBe(0n);
    const abi = parseAbi(['function multicall(uint256,bytes[])', 'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum))', 'function unwrapWETH9(uint256 amountMinimum, address recipient)']);
    const outer = decodeFunctionData({ abi, data: s.tx.data });
    const calls = outer.args![1] as Hex[];
    expect(calls).toHaveLength(2);
    const swap = decodeFunctionData({ abi, data: calls[0]! });
    const unwrap = decodeFunctionData({ abi, data: calls[1]! });
    expect((swap.args![0] as { recipient: string }).recipient).toBe('0x0000000000000000000000000000000000000002');
    expect(unwrap.functionName).toBe('unwrapWETH9');
    expect(unwrap.args![0]).toBe(quote.quote.minimumReceived);
    expect(String(unwrap.args![1]).toLowerCase()).toBe(USER);
    expect(s.checks.map((c) => c.label)).toContain('ETH is paid out to you');
  });

  it('pathFromCalldata ignores calldata that is not multicall(exactInput)', () => {
    const other = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), functionName: 'approve', args: [ROUTER, 1n] });
    expect(pathFromCalldata(other as Hex)).toBeNull();
  });
});

describe('swaps through the Omega swap contract (once its venues are switched on)', () => {
  const ADAPTER = '0x00000000000000000000000000000000000ada97' as const;
  const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as const;
  const deployments = chain.UNIVERSAL_ADAPTER_DEPLOYMENTS as Record<number, `0x${string}`>;
  const LIVE_ADAPTER = deployments[4663];
  const ok = { adapter: ADAPTER, feeBps: 30, feeSide: 'input' as const, feeToken: WETH_A as `0x${string}`, blocked: [] };
  beforeEach(() => {
    deployments[4663] = ADAPTER;
    vi.mocked(chain.readUniversalVenueStatus).mockResolvedValue({ venue: ROUTER, kind: 0, enabled: true, opensAt: null });
    vi.mocked(chain.quoteAnyTokenRoute).mockReset();
    vi.mocked(chain.checkUniversalRoute).mockReset();
    vi.mocked(chain.readUniversalFeeBps).mockResolvedValue(30);
    vi.mocked(chain.resolveOmegaFee).mockResolvedValue({ product: 'SWAP_STANDARD', deployed: true, bps: 30, table: {} as never });
  });
  afterEach(() => {
    if (LIVE_ADAPTER) deployments[4663] = LIVE_ADAPTER;
    else delete deployments[4663];
    vi.mocked(chain.readUniversalVenueStatus).mockResolvedValue({ venue: ROUTER, kind: 0, enabled: false, opensAt: 1797528443 });
  });

  const omegaRoute = (over: Partial<AnyTokenRoute> = {}) =>
    route({ legs: [chain.v3Leg(ROUTER, [WETH_A, NEWT], [3000])], feeBps: 30, feeAmount: 3n * 10n ** 12n, priceImpactBps: 42, ...over });

  async function oq(tokenIn: Asset, tokenOut: Asset, r = omegaRoute(), check: Partial<chain.UniversalRouteCheck> = {}): Promise<AnyTokenQuote> {
    vi.mocked(chain.quoteAnyTokenRoute).mockResolvedValueOnce(r);
    vi.mocked(chain.checkUniversalRoute).mockResolvedValueOnce({ ...ok, ...check });
    return (await fetchAnyTokenQuote(rc, { tokenIn, tokenOut, amountIn: 10n ** 15n, recipient: USER, slippageBps: 50, now: 1_000_000 })).data;
  }

  it('every route, even all-v3, goes through the contract with the live fee rate', async () => {
    const r = await oq(ETH, NEWT_ASSET);
    expect(vi.mocked(chain.quoteAnyTokenRoute).mock.calls[0]![1]).toMatchObject({ feeBps: 30 });
    expect(r.mode).toBe('omega');
    expect(r.adapter).toBe(ADAPTER);
    expect(r.omegaFee).toMatchObject({ bps: 30, amount: 3n * 10n ** 12n, side: 'input', token: { symbol: 'ETH' } });
    expect(r.omegaFee!.text).toBe('0.30% (0.000003 ETH)');
    expect(r.quote.target).toBe(ADAPTER);
    expect(r.quote.priceImpactBps).toBe(42);
    expect(r.quote.limitations).toContain(ANY_TOKEN_TEXT.viaOmega);
    expect(r.quote.fees.find((f) => f.kind === 'omega')).toMatchObject({ amount: 3n * 10n ** 12n, precision: 'exact' });
    const t = await oq(NEWT_ASSET, USDG, omegaRoute({ feeSide: 'output', feeToken: USDG.address as `0x${string}` }), { feeSide: 'output', feeToken: USDG.address as `0x${string}` });
    expect(t.quote.approval).toMatchObject({ spender: ADAPTER, amount: 10n ** 15n });
    expect(t.omegaFee!.text).toMatch(/^0\.30% \(about .* USDG\)$/);
  });

  it('refuses when the fee table and the contract disagree (rate changing)', async () => {
    vi.mocked(chain.resolveOmegaFee).mockResolvedValueOnce({ product: 'SWAP_STANDARD', deployed: true, bps: 25, table: {} as never });
    await expect(fetchAnyTokenQuote(rc, { tokenIn: ETH, tokenOut: NEWT_ASSET, amountIn: 1n, recipient: USER, slippageBps: 50 })).rejects.toThrow(ANY_TOKEN_TEXT.feeChanging);
  });

  it('a venue the contract does not allow yet is price-only and named', async () => {
    const r = await oq(ETH, NEWT_ASSET, omegaRoute({ venues: ['uniswap-v4'], v3Only: false, directV3Path: undefined }), { blocked: [{ venue: PM, kind: 1, name: 'Uniswap v4' }] });
    expect(r.mode).toBe('quote_only');
    expect(r.priceOnlyReason).toBe('This route trades on Uniswap v4, which the Omega swap contract does not allow yet.');
    expect(priceOnlyReason(omegaRoute({ executable: false, venues: ['pons-curve'] }), ok)).toMatch(/Pons launch curve/);
    expect(priceOnlyReason(omegaRoute(), { ...ok, feeToken: USDG.address as `0x${string}` })).toMatch(/different token/);
    await expect(async () => planOmegaSwap(r, USER, undefined, 1_001_000)).rejects.toThrow(/does not allow/);
  });

  it('ETH in: one swap call to the contract, ETH value, independent check passes', async () => {
    const plan = planOmegaSwap(await oq(ETH, NEWT_ASSET), USER, undefined, 1_001_000, 7n);
    expect(plan.steps.map((s) => s.id)).toEqual(['swap']);
    expect(plan.problems).toEqual([]);
    expect(plan.consistent).toBe(true);
    const s = plan.steps[0]!;
    expect(s.tx).toMatchObject({ to: ADAPTER, value: 10n ** 15n, chainId: 4663 });
    const d = decodeFunctionData({ abi: chain.UNIVERSAL_ADAPTER_ABI, data: s.tx.data });
    const [quote, sig] = d.args as unknown as [chain.UniversalSwapQuoteStruct, Hex];
    expect(sig).toBe('0x');
    const low = (x: string) => x.toLowerCase();
    expect({ ...quote, user: low(quote.user), recipient: low(quote.recipient), tokenIn: low(quote.tokenIn), tokenOut: low(quote.tokenOut) }).toMatchObject({ user: USER, recipient: USER, tokenIn: WETH_A, tokenOut: NEWT, amountIn: 10n ** 15n, feeBps: 30, nonce: 7n, deadline: 1060n });
    expect(quote.minAmountOut).toBe(995_000n * 10n ** 15n);
    expect(s.checks.every((c) => c.ok)).toBe(true);
    expect(s.checks.map((c) => c.label)).toContain('Independent check of the whole transaction');
  });

  it('token in: exact approval of the contract first; a tampered minimum fails the check', async () => {
    const r = omegaRoute({ legs: [chain.v3Leg(ROUTER, [NEWT, WETH_A], [3000])], feeSide: 'output', feeToken: WETH_A });
    const q2 = await oq(NEWT_ASSET, WETH, r, { feeSide: 'output' });
    const plan = planOmegaSwap(q2, USER, 0n, 1_001_000);
    expect(plan.steps.map((s) => s.id)).toEqual(['approve', 'swap']);
    expect(plan.consistent).toBe(true);
    const a = decodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), data: plan.steps[0]!.tx.data });
    expect(String(a.args[0]).toLowerCase()).toBe(ADAPTER);
    expect(a.args[1]).toBe(10n ** 15n);
    expect(plan.steps[0]!.checks[0]!.label).toBe('Approves the Omega swap contract');
    const tampered = { ...q2, quote: { ...q2.quote, minimumReceived: q2.quote.minimumReceived + 1n } };
    const bad = planOmegaSwap({ ...tampered, route: { ...q2.route, minAmountOut: q2.route.minAmountOut } }, USER, 10n ** 15n, 1_001_000);
    expect(bad.consistent).toBe(false);
    expect(bad.problems.join(' ')).toMatch(/minimum/);
  });
});
