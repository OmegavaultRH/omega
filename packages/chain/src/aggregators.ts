/**
 * Swap quote comparison on Robinhood Chain (4663): Uniswap v4 (on-chain Quoter, read-only) and two keyless aggregator
 * APIs, KyberSwap and ParaSwap (Velora). QUOTES ONLY: execution stays on Uniswap v3 SwapRouter02 (uniswap.ts).
 *
 * Why quotes-only for the aggregators: KyberSwap MetaAggregationRouterV2 and ParaSwap AugustusV6.2 swaps carry an
 * executor address plus opaque executor bytecode/route data (`executorData`, `SwapExecutionDescription`). Omega's
 * analyzer can decode the outer call but cannot prove what the executor does with the user's tokens, so the calldata
 * is never requested or offered for signing. Each answer is still checked: the router the API names must equal the
 * pinned, on-chain-verified router (docs/research/providers-4663.md §2), otherwise the quote is shown as refused.
 *
 * Uniswap v4: Quoter 0x8dc1…8f94 (chain-support-matrix D + C; poolManager() = PoolManager 0x8366…0951 read 2026-12-14).
 * Pools are probed with the standard fee/tick-spacing pairs and no hooks, for native ETH and WETH. Read-only eth_call.
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import type { ReadClient } from './read.ts';
import type { FetchLike } from './across.ts';

type Addr = `0x${string}`;
export const NATIVE_SENTINEL = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const;

export const AGGREGATOR_ROUTERS: Readonly<Record<number, { kyberswap: Addr; paraswap: Addr }>> = {
  4663: {
    /** MetaAggregationRouterV2: code 13,724 B on 4663; the live API returned this routerAddress. */
    kyberswap: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
    /** AugustusV6.2: differs from Arbitrum One in immutables only (WETH, v3 factory); the API returned it. */
    paraswap: '0x6a000f20005980200259b80c5102003040001068',
  },
};
export const KYBERSWAP_API = 'https://aggregator-api.kyberswap.com' as const;
export const PARASWAP_API = 'https://api.paraswap.io' as const;
const KYBER_SLUG: Readonly<Record<number, string>> = { 4663: 'robinhood' };

export type AltProvider = 'uniswap-v4' | 'kyberswap' | 'paraswap';
export interface AltQuoteRequest {
  chainId: number;
  tokenIn: { address: Addr | 'native'; decimals: number };
  tokenOut: { address: Addr | 'native'; decimals: number };
  amountIn: bigint;
}

export type AltQuote =
  | { provider: AltProvider; status: 'ok'; amountOut: bigint; route: string; router?: Addr; gasUnits?: bigint; detail?: string; observedAt: number; executable: false }
  | { provider: AltProvider; status: 'refused' | 'unavailable'; reason: string; observedAt: number; executable: false };

const lc = (a: string) => a.toLowerCase();
const apiToken = (t: AltQuoteRequest['tokenIn']) => (t.address === 'native' ? NATIVE_SENTINEL : getAddress(t.address));

// ------------------------------------------------------------------------------------------------ KyberSwap
const KyberSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
  data: z
    .object({
      routeSummary: z.object({ tokenIn: z.string(), tokenOut: z.string(), amountIn: z.string().regex(/^\d+$/), amountOut: z.string().regex(/^\d+$/), gas: z.string().regex(/^\d+$/).optional(), route: z.array(z.array(z.object({ pool: z.string(), exchange: z.string() }).passthrough())).optional() }).passthrough(),
      routerAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    })
    .optional(),
});

export function kyberQuoteFromResponse(req: AltQuoteRequest, raw: unknown, now: number): AltQuote {
  const pinned = AGGREGATOR_ROUTERS[req.chainId]?.kyberswap;
  const r = KyberSchema.parse(raw);
  if (r.code !== 0 || !r.data) return { provider: 'kyberswap', status: 'unavailable', reason: (r.message ?? `code ${r.code}`).slice(0, 160), observedAt: now, executable: false };
  if (!pinned || lc(r.data.routerAddress) !== lc(pinned)) return { provider: 'kyberswap', status: 'refused', reason: `API named router ${r.data.routerAddress}, not the verified ${pinned ?? '(none pinned)'}`, observedAt: now, executable: false };
  const s = r.data.routeSummary;
  if (lc(s.tokenIn) !== lc(apiToken(req.tokenIn)) || lc(s.tokenOut) !== lc(apiToken(req.tokenOut)) || BigInt(s.amountIn) !== req.amountIn) return { provider: 'kyberswap', status: 'refused', reason: 'API answered for a different token pair or amount', observedAt: now, executable: false };
  const hops = (s.route ?? []).flat().map((h) => h.exchange);
  return { provider: 'kyberswap', status: 'ok', amountOut: BigInt(s.amountOut), route: hops.length ? [...new Set(hops)].join(' + ') : 'KyberSwap route', router: getAddress(r.data.routerAddress), ...(s.gas ? { gasUnits: BigInt(s.gas) } : {}), observedAt: now, executable: false };
}

export function kyberQuoteUrl(req: AltQuoteRequest): string {
  const slug = KYBER_SLUG[req.chainId];
  if (!slug) throw new Error(`KyberSwap has no slug for chain ${req.chainId}`);
  return `${KYBERSWAP_API}/${slug}/api/v1/routes?${new URLSearchParams({ tokenIn: apiToken(req.tokenIn), tokenOut: apiToken(req.tokenOut), amountIn: req.amountIn.toString() })}`;
}

// ------------------------------------------------------------------------------------------------ ParaSwap
const ParaSchema = z.object({
  error: z.string().optional(),
  priceRoute: z
    .object({
      network: z.number(),
      srcToken: z.string(),
      destToken: z.string(),
      srcAmount: z.string().regex(/^\d+$/),
      destAmount: z.string().regex(/^\d+$/),
      contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
      tokenTransferProxy: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
      gasCost: z.string().optional(),
      partnerFee: z.number().optional(),
      bestRoute: z.array(z.object({ swaps: z.array(z.object({ swapExchanges: z.array(z.object({ exchange: z.string() }).passthrough()) }).passthrough()) }).passthrough()).optional(),
    })
    .passthrough()
    .optional(),
});

/** Neutral partner tag: the default `anon` partner adds a fee; this tag is not registered to anyone and carries none. */
export const PARASWAP_PARTNER = 'omega-quote-only' as const;

export function paraswapQuoteUrl(req: AltQuoteRequest): string {
  return `${PARASWAP_API}/prices?${new URLSearchParams({ network: String(req.chainId), srcToken: apiToken(req.tokenIn), srcDecimals: String(req.tokenIn.decimals), destToken: apiToken(req.tokenOut), destDecimals: String(req.tokenOut.decimals), amount: req.amountIn.toString(), side: 'SELL', version: '6.2', partner: PARASWAP_PARTNER })}`;
}

export function paraswapQuoteFromResponse(req: AltQuoteRequest, raw: unknown, now: number): AltQuote {
  const pinned = AGGREGATOR_ROUTERS[req.chainId]?.paraswap;
  const r = ParaSchema.parse(raw);
  if (!r.priceRoute) return { provider: 'paraswap', status: 'unavailable', reason: (r.error ?? 'no route').slice(0, 160), observedAt: now, executable: false };
  const p = r.priceRoute;
  if (p.network !== req.chainId) return { provider: 'paraswap', status: 'refused', reason: `API answered for network ${p.network}`, observedAt: now, executable: false };
  if (!pinned || lc(p.contractAddress) !== lc(pinned) || lc(p.tokenTransferProxy) !== lc(pinned)) return { provider: 'paraswap', status: 'refused', reason: `API named ${p.contractAddress} / spender ${p.tokenTransferProxy}, not the verified ${pinned ?? '(none pinned)'}`, observedAt: now, executable: false };
  if (lc(p.srcToken) !== lc(apiToken(req.tokenIn)) || lc(p.destToken) !== lc(apiToken(req.tokenOut)) || BigInt(p.srcAmount) !== req.amountIn) return { provider: 'paraswap', status: 'refused', reason: 'API answered for a different token pair or amount', observedAt: now, executable: false };
  const ex = (p.bestRoute ?? []).flatMap((b) => b.swaps.flatMap((s) => s.swapExchanges.map((e) => e.exchange)));
  return { provider: 'paraswap', status: 'ok', amountOut: BigInt(p.destAmount), route: ex.length ? [...new Set(ex)].join(' + ') : 'ParaSwap route', router: getAddress(p.contractAddress), ...(p.gasCost && /^\d+$/.test(p.gasCost) ? { gasUnits: BigInt(p.gasCost) } : {}), ...(p.partnerFee ? { detail: `partner fee ${p.partnerFee}` } : {}), observedAt: now, executable: false };
}

async function fetchAlt(provider: 'kyberswap' | 'paraswap', url: string, parse: (raw: unknown) => AltQuote, fetchFn: FetchLike, now: number, signal?: AbortSignal): Promise<AltQuote> {
  try {
    const res = await fetchFn(url, signal ? { signal } : undefined);
    const body = await res.json().catch(() => null);
    if (!res.ok && provider === 'kyberswap') return parse(body);
    if (!res.ok) return parse(body ?? { error: `HTTP ${res.status}` });
    return parse(body);
  } catch (e) {
    return { provider, status: 'unavailable', reason: (e as Error).message.slice(0, 160), observedAt: now, executable: false };
  }
}

export function quoteKyberSwap(req: AltQuoteRequest, opts: { fetchFn?: FetchLike; now?: number; signal?: AbortSignal } = {}): Promise<AltQuote> {
  const now = opts.now ?? Date.now();
  return fetchAlt('kyberswap', kyberQuoteUrl(req), (b) => kyberQuoteFromResponse(req, b, now), opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike), now, opts.signal);
}

export function quoteParaSwap(req: AltQuoteRequest, opts: { fetchFn?: FetchLike; now?: number; signal?: AbortSignal } = {}): Promise<AltQuote> {
  const now = opts.now ?? Date.now();
  return fetchAlt('paraswap', paraswapQuoteUrl(req), (b) => paraswapQuoteFromResponse(req, b, now), opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike), now, opts.signal);
}

// ------------------------------------------------------------------------------------------------ Uniswap v4
export const UNISWAP_V4_DEPLOYMENTS: Readonly<Record<number, { quoter: Addr; poolManager: Addr; stateView: Addr; weth: Addr }>> = {
  4663: {
    quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
    poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
    stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
    weth: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  },
  // Base mainnet: Uniswap's v4 deployment page (docs.uniswap.org/contracts/v4/deployments), code checked on chain
  // 2026-12-21. The PoolManager is the v4 venue of the Omega swap router on Base (contracts/deploy/base.config.json).
  8453: {
    quoter: '0xe1a6c5803e3c44368b171bd680c7d32dfc92ca47',
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
    stateView: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71',
    weth: '0x4200000000000000000000000000000000000006',
  },
  // Arbitrum One, OP Mainnet, Unichain: Uniswap's v4 deployment page; StateView.poolManager() and V4Quoter.poolManager()
  // read on each chain 2026-12-22 and equal to the PoolManager pinned in contracts/deploy/<chain>.config.json.
  42161: {
    quoter: '0x3972c00f7ed4885e145823eb7c655375d275a1c5',
    poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    stateView: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990',
    weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  },
  10: {
    quoter: '0x1f3131a13296fb91c90870043742c3cdbff1a8d7',
    poolManager: '0x9a13f98cb987694c9f086b1f5eb990eea8264ec3',
    stateView: '0xc18a3169788f4f75a170290584eca6395c75ecdb',
    weth: '0x4200000000000000000000000000000000000006',
  },
  130: {
    quoter: '0x333e3c607b141b18ff6de9f258db6e77fe7491e0',
    poolManager: '0x1f98400000000000000000000000000000000004',
    stateView: '0x86e8631a016f9068c3f085faf484ee3f5fdee8f2',
    weth: '0x4200000000000000000000000000000000000006',
  },
};
export const V4_POOL_PARAMS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
] as const;
export const V4_QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)',
  'function poolManager() view returns (address)',
]);
const ZERO = '0x0000000000000000000000000000000000000000' as const;

/** Best Uniswap v4 quote over standard hookless pools (native ETH and WETH variants). Read-only eth_call. */
export async function quoteUniswapV4(rc: ReadClient, req: AltQuoteRequest, blockNumber?: bigint): Promise<AltQuote> {
  const now = Date.now();
  const d = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  if (!d) return { provider: 'uniswap-v4', status: 'unavailable', reason: `no verified v4 Quoter for chain ${rc.chain.id}`, observedAt: now, executable: false };
  if (req.amountIn >= 1n << 128n) return { provider: 'uniswap-v4', status: 'unavailable', reason: 'amount too large for the v4 quoter', observedAt: now, executable: false };
  const variants = (t: AltQuoteRequest['tokenIn']): Addr[] => (t.address === 'native' || lc(t.address) === d.weth ? [ZERO, d.weth] : [lc(t.address) as Addr]);
  const block = blockNumber ?? (await rc.client.getBlockNumber());
  const tries: Promise<{ amountOut: bigint; gas: bigint; label: string } | null>[] = [];
  for (const a of variants(req.tokenIn))
    for (const b of variants(req.tokenOut)) {
      if (a === b || (a === ZERO && b === d.weth) || (a === d.weth && b === ZERO)) continue;
      for (const p of V4_POOL_PARAMS) {
        const [c0, c1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
        const data = encodeFunctionData({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', args: [{ poolKey: { currency0: getAddress(c0), currency1: getAddress(c1), fee: p.fee, tickSpacing: p.tickSpacing, hooks: ZERO }, zeroForOne: c0 === a, exactAmount: req.amountIn, hookData: '0x' }] });
        tries.push(
          rc.client
            .call({ to: d.quoter, data, blockNumber: block })
            .then((r) => {
              if (!r.data) return null;
              const [amountOut, gas] = decodeFunctionResult({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', data: r.data as Hex });
              return { amountOut, gas, label: `v4 ${a === ZERO || b === ZERO ? 'ETH' : 'WETH'} pool, fee ${p.fee / 10_000}%` };
            })
            .catch(() => null),
        );
      }
    }
  const results = (await Promise.all(tries)).filter((x): x is NonNullable<typeof x> => !!x && x.amountOut > 0n);
  if (results.length === 0) return { provider: 'uniswap-v4', status: 'unavailable', reason: 'no hookless v4 pool with liquidity for this pair', observedAt: now, executable: false };
  const best = results.reduce((x, y) => (y.amountOut > x.amountOut ? y : x));
  return { provider: 'uniswap-v4', status: 'ok', amountOut: best.amountOut, route: best.label, router: getAddress(d.quoter), gasUnits: best.gas, detail: `eth_call at block ${block} on ${rc.provider}`, observedAt: now, executable: false };
}

// ------------------------------------------------------------------------------------------------ comparison
export interface SwapComparisonRow {
  provider: 'uniswap-v3' | AltProvider;
  label: string;
  amountOut: bigint | null;
  /** Difference vs the executable Uniswap v3 quote, in bps (positive = more output than v3). */
  diffBps: number | null;
  executable: boolean;
  status: 'ok' | 'refused' | 'unavailable';
  note: string;
}

export const ALT_LABEL: Readonly<Record<'uniswap-v3' | AltProvider, string>> = {
  'uniswap-v3': 'Uniswap v3 (direct)',
  'uniswap-v4': 'Uniswap v4 (direct)',
  kyberswap: 'KyberSwap',
  paraswap: 'ParaSwap (Velora)',
};

export function diffBps(base: bigint, other: bigint): number {
  if (base <= 0n) return 0;
  return Number(((other - base) * 10_000n) / base);
}

/** Rows sorted by output (best first). Only the Uniswap v3 row is executable. */
export function compareSwapQuotes(v3AmountOut: bigint, v3Route: string, alts: readonly AltQuote[]): { rows: SwapComparisonRow[]; best: SwapComparisonRow; v3IsBest: boolean } {
  const rows: SwapComparisonRow[] = [
    { provider: 'uniswap-v3', label: ALT_LABEL['uniswap-v3'], amountOut: v3AmountOut, diffBps: 0, executable: true, status: 'ok', note: `${v3Route}. Executed here: calldata built and checked by Omega.` },
    ...alts.map((a): SwapComparisonRow =>
      a.status === 'ok'
        ? { provider: a.provider, label: ALT_LABEL[a.provider], amountOut: a.amountOut, diffBps: diffBps(v3AmountOut, a.amountOut), executable: false, status: 'ok', note: `${a.route}. Quote only${a.provider === 'uniswap-v4' ? ': v4 execution is not built yet' : ': the router calldata cannot be fully decoded, so it is not offered for signing'}.` }
        : { provider: a.provider, label: ALT_LABEL[a.provider], amountOut: null, diffBps: null, executable: false, status: a.status, note: a.reason },
    ),
  ];
  const ok = rows.filter((r) => r.amountOut !== null);
  const best = ok.reduce((x, y) => (y.amountOut! > x.amountOut! ? y : x));
  rows.sort((a, b) => (a.amountOut === null ? 1 : b.amountOut === null ? -1 : a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0));
  return { rows, best, v3IsBest: best.provider === 'uniswap-v3' || best.amountOut === v3AmountOut };
}
