/**
 * Plain view of the public API's revenue summary (GET /v1/revenue/summary). Amounts stay per asset (never summed
 * across assets) and are formatted from raw base units. Anything that does not look like the documented shape is
 * refused, so the screen never shows a guessed number. Tested in test/claims.test.ts.
 */
import { formatFixed } from '@omega/design/geometry';

export const DEFAULT_API_BASE = 'https://api.omegavault.tech';

export interface RevenueRow {
  symbol: string;
  received: string;
  settled: string;
  pending: string;
}

export type RevenueView = { kind: 'empty'; block: string | null } | { kind: 'rows'; block: string | null; rows: RevenueRow[] };

const uint = (v: unknown): bigint | null => (typeof v === 'string' && /^[0-9]+$/.test(v) ? BigInt(v) : null);

export function revenueView(body: unknown): RevenueView {
  if (!body || typeof body !== 'object') throw new Error('The public API sent an answer we could not read.');
  const b = body as { byAsset?: unknown; provenance?: { toBlock?: unknown } };
  if (!Array.isArray(b.byAsset)) throw new Error('The public API sent an answer we could not read.');
  const block = typeof b.provenance?.toBlock === 'string' && b.provenance.toBlock !== '0' ? b.provenance.toBlock : null;
  const rows: RevenueRow[] = [];
  for (const a of b.byAsset as { asset?: { symbol?: unknown; decimals?: unknown }; received?: unknown; realized?: unknown; pending?: unknown }[]) {
    const decimals = typeof a.asset?.decimals === 'number' && Number.isInteger(a.asset.decimals) && a.asset.decimals >= 0 && a.asset.decimals <= 36 ? a.asset.decimals : null;
    const received = uint(a.received);
    const settled = uint(a.realized);
    const pending = uint(a.pending);
    if (decimals === null || received === null || settled === null || pending === null) throw new Error('The public API sent an amount we could not read.');
    const symbol = typeof a.asset?.symbol === 'string' && a.asset.symbol ? a.asset.symbol : 'UNVERIFIED';
    rows.push({ symbol, received: formatFixed(received, decimals, 6).text, settled: formatFixed(settled, decimals, 6).text, pending: formatFixed(pending, decimals, 6).text });
  }
  return rows.length ? { kind: 'rows', block, rows } : { kind: 'empty', block };
}
