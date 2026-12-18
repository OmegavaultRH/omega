/**
 * Balance history as seen by THIS device: every live read of the native balance is kept (value changes, or at most one
 * point per 10 minutes), in this extension's own localStorage, for the last 30 days. Nothing is fetched or estimated;
 * the chart only ever draws numbers the extension actually read. Public data (an address's balance), never secrets.
 */
import { useEffect, useMemo, useState } from 'react';
import type { ChartPoint } from '@omega/design/glass';

const MAX_POINTS = 240;
const KEEP_MS = 30 * 86_400_000;
const MIN_GAP_MS = 10 * 60_000;

const keyOf = (chainId: number, address: string) => `omega.hist.${chainId}.${address.toLowerCase()}`;

function load(key: string): ChartPoint[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((p): p is ChartPoint => typeof p?.t === 'number' && typeof p?.v === 'number') : [];
  } catch {
    return [];
  }
}

/** Record `value` (in whole units, e.g. ETH) observed at `at`, and return the device's history for this address. */
export function useBalanceHistory(chainId: number, address: string | undefined, value: number | undefined, at: number | undefined): ChartPoint[] {
  const key = address ? keyOf(chainId, address) : null;
  const [pts, setPts] = useState<ChartPoint[]>(() => (key ? load(key) : []));
  useEffect(() => setPts(key ? load(key) : []), [key]);
  useEffect(() => {
    if (!key || value === undefined || at === undefined || !Number.isFinite(value)) return;
    const cur = load(key).filter((p) => p.t > Date.now() - KEEP_MS);
    const last = cur[cur.length - 1];
    if (last && last.t >= at) return;
    if (last && last.v === value && at - last.t < MIN_GAP_MS) return;
    const next = [...cur, { t: at, v: value }].slice(-MAX_POINTS);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* storage full: keep showing what we have */
    }
    setPts(next);
  }, [key, value, at]);
  return pts;
}

/** Deterministic practice series for demo mode (clearly stamped DEMO in the UI). */
export function useDemoHistory(end: number): ChartPoint[] {
  return useMemo(() => {
    const now = Date.now();
    const out: ChartPoint[] = [];
    let v = end * 0.82;
    for (let i = 0; i < 30; i++) {
      v += Math.sin(i * 1.7) * end * 0.018 + end * 0.0062;
      out.push({ t: now - (29 - i) * 86_400_000, v: i === 29 ? end : v });
    }
    return out;
  }, [end]);
}
