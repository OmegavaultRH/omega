/**
 * Price comparison next to the executable Uniswap v3 quote: Uniswap v4 (on-chain Quoter), KyberSwap and ParaSwap
 * (keyless APIs). QUOTES ONLY: aggregator calldata cannot be fully decoded here, so only the Uniswap v3 route is ever
 * prepared for signing. Each aggregator answer must name its pinned router or it is shown as refused.
 */
import { compareSwapQuotes, quoteKyberSwap, quoteParaSwap, quoteUniswapV4, type AltQuote, type AltQuoteRequest, type FetchLike, type ReadClient, type SwapComparisonRow } from '@omega/chain';
import { formatFixed } from '@omega/design/geometry';

export function altRequest(tokenIn: { address: `0x${string}` | 'native'; decimals: number }, tokenOut: { address: `0x${string}` | 'native'; decimals: number }, amountIn: bigint, chainId = 4663): AltQuoteRequest {
  const a = (t: typeof tokenIn) => (t.address === 'native' ? ('native' as const) : (t.address.toLowerCase() as `0x${string}`));
  return { chainId, tokenIn: { address: a(tokenIn), decimals: tokenIn.decimals }, tokenOut: { address: a(tokenOut), decimals: tokenOut.decimals }, amountIn };
}

/** Every alternative source, in parallel. Never throws: a failed source becomes an 'unavailable' row. */
export async function fetchAltQuotes(rc: ReadClient, req: AltQuoteRequest, opts: { fetchFn?: FetchLike } = {}): Promise<AltQuote[]> {
  const o = opts.fetchFn ? { fetchFn: opts.fetchFn } : {};
  const fail = (provider: AltQuote['provider']) => (e: unknown): AltQuote => ({ provider, status: 'unavailable', reason: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 160), observedAt: Date.now(), executable: false });
  return Promise.all([quoteUniswapV4(rc, req).catch(fail('uniswap-v4')), quoteKyberSwap(req, o).catch(fail('kyberswap')), quoteParaSwap(req, o).catch(fail('paraswap'))]);
}

export interface ComparisonView {
  rows: (SwapComparisonRow & { amountText: string; diffText: string; execText: string; best: boolean })[];
  /** One honest sentence about the result. */
  summary: string;
}

export function comparisonView(v3Out: bigint, v3Route: string, alts: readonly AltQuote[], out: { decimals: number; symbol: string }): ComparisonView {
  const c = compareSwapQuotes(v3Out, v3Route, alts);
  const fmt = (x: bigint) => `${formatFixed(x, out.decimals, Math.min(out.decimals, 6)).text} ${out.symbol}`;
  const rows = c.rows.map((r) => ({
    ...r,
    amountText: r.amountOut !== null ? fmt(r.amountOut) : 'n/a',
    diffText: r.diffBps === null ? 'n/a' : r.provider === 'uniswap-v3' ? 'baseline' : `${r.diffBps >= 0 ? '+' : ''}${(r.diffBps / 100).toFixed(2)} %`,
    execText: r.executable ? 'CAN SWAP HERE' : r.status === 'ok' ? 'PRICE ONLY' : r.status === 'refused' ? 'REFUSED' : 'UNAVAILABLE',
    best: r === c.best,
  }));
  const bestAlt = c.rows.find((r) => r.amountOut !== null && !r.executable);
  const summary =
    !c.v3IsBest && bestAlt?.amountOut
      ? `${bestAlt.label} quotes ${fmt(bestAlt.amountOut - v3Out)} more (${((bestAlt.diffBps ?? 0) / 100).toFixed(2)} %). Omega only lets you swap through Uniswap v3, because we can\'t fully check the other routes here. They are shown as a price only.`
      : 'Uniswap v3 has the best price of these. The others are shown as a price only.';
  return { rows, summary };
}
