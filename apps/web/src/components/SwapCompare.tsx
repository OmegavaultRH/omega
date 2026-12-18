/**
 * Price comparison next to the executable Uniswap v3 quote: Uniswap v4 (on-chain Quoter), KyberSwap and ParaSwap
 * (keyless APIs). Quotes only: aggregator calldata cannot be fully decoded (opaque executor payloads), so only the
 * Uniswap v3 route is ever offered for signing. Each aggregator answer must name its pinned router or it is refused.
 */
import { compareSwapQuotes, quoteKyberSwap, quoteParaSwap, quoteUniswapV4, type AltQuote, type AltQuoteRequest } from '@omega/chain';
import { assetId, formatUnits, type Asset } from '@omega/domain';
import { Stamp } from '@omega/design';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { Note } from '../app/ui.tsx';

export function altRequest(tIn: Asset, tOut: Asset, amountIn: bigint): AltQuoteRequest {
  const a = (t: Asset) => (t.address === 'native' ? ('native' as const) : (t.address.toLowerCase() as `0x${string}`));
  return { chainId: 4663, tokenIn: { address: a(tIn), decimals: tIn.decimals }, tokenOut: { address: a(tOut), decimals: tOut.decimals }, amountIn };
}

export function SwapCompare({ tIn, tOut, amountIn, v3Out, v3Route }: { tIn: Asset; tOut: Asset; amountIn: bigint; v3Out: bigint; v3Route: string }) {
  const req = altRequest(tIn, tOut, amountIn);
  const q = useQuery<AltQuote[]>(`quote:compare:${assetId(tIn)}>${assetId(tOut)}:${amountIn}`, async () => {
    const rc = readClient(4663);
    const all = await Promise.all([quoteUniswapV4(rc, req).catch((e: Error): AltQuote => ({ provider: 'uniswap-v4', status: 'unavailable', reason: e.message.slice(0, 160), observedAt: Date.now(), executable: false })), quoteKyberSwap(req), quoteParaSwap(req)]);
    return { data: all, source: `${rc.provider} + KyberSwap + ParaSwap APIs` };
  }, { maxAgeMs: 25_000, timeoutMs: 15_000 });
  const fmt = (x: bigint) => `${formatUnits(x, tOut.decimals, { fixedDecimals: Math.min(tOut.decimals, 6) })} ${tOut.symbol}`;
  if (!q.data) return <p className="w-fresh" data-testid="swap-compare">{q.status === 'error' ? 'Can’t compare prices right now.' : 'Comparing prices (Uniswap v4, KyberSwap, ParaSwap)…'}</p>;
  const c = compareSwapQuotes(v3Out, v3Route, q.data);
  const bestAlt = c.rows.find((r) => r.amountOut !== null && !r.executable);
  return (
    <div className="w-stack" data-testid="swap-compare">
      <table className="w-table" aria-label="Price comparison">
        <thead>
          <tr>
            <th>Source</th>
            <th>You get</th>
            <th>vs Uniswap v3</th>
            <th>Execution</th>
          </tr>
        </thead>
        <tbody>
          {c.rows.map((r) => (
            <tr key={r.provider} title={r.note}>
              <td>
                {r.label}
                {r === c.best ? <Stamp kind="final" size="sm" detail="best price" /> : null}
              </td>
              <td className="data">{r.amountOut !== null ? fmt(r.amountOut) : 'n/a'}</td>
              <td className="data">{r.diffBps === null ? 'n/a' : r.provider === 'uniswap-v3' ? 'reference' : `${r.diffBps >= 0 ? '+' : ''}${(r.diffBps / 100).toFixed(2)}%`}</td>
              <td>{r.executable ? 'Used here' : r.status === 'ok' ? <span className="w-fresh">Price only</span> : <span className="w-fresh">{r.status === 'refused' ? `Not used: ${r.note}` : r.note}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!c.v3IsBest && bestAlt?.amountOut ? (
        <Note k="Price">
          {bestAlt.label} offers {fmt(bestAlt.amountOut - v3Out)} more ({((bestAlt.diffBps ?? 0) / 100).toFixed(2)}%). Omega only swaps through Uniswap v3, because we can’t fully check the other services’ transactions before you sign. Their prices are shown for comparison only.
        </Note>
      ) : (
        <p className="w-fresh">Uniswap v3 gives the best price here. The others are shown for comparison only.</p>
      )}
    </div>
  );
}
