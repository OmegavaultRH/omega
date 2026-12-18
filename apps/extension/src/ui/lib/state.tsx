import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ClientError, onStorageChange, send } from './client.ts';
import type { Snapshot, Surface } from './types.ts';

interface Ctx {
  snap: Snapshot | null;
  error: string | null;
  refresh: () => Promise<void>;
  surface: Surface;
}
const AppCtx = createContext<Ctx | null>(null);

export function AppStateProvider({ surface, children }: { surface: Surface; children: ReactNode }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);
  const again = useRef(false);
  const refresh = useCallback(async () => {
    if (inflight.current) {
      again.current = true;
      return;
    }
    inflight.current = true;
    try {
      do {
        again.current = false;
        setSnap(await send<Snapshot>('state.get'));
        setError(null);
      } while (again.current);
    } catch (e) {
      setError(e instanceof ClientError ? e.message : 'Could not read state');
    } finally {
      inflight.current = false;
    }
  }, []);
  useEffect(() => {
    void refresh();
    return onStorageChange(() => void refresh());
  }, [refresh]);
  return <AppCtx.Provider value={{ snap, error, refresh, surface }}>{children}</AppCtx.Provider>;
}

export function useApp(): Ctx {
  const c = useContext(AppCtx);
  if (!c) throw new Error('AppStateProvider missing');
  return c;
}

/** Async read with honest states: loading | ok (with observedAt) | error. Never returns a fabricated value. */
export type Live<T> = { status: 'idle' } | { status: 'loading'; prev?: T; at?: number } | { status: 'ok'; data: T; at: number } | { status: 'error'; error: string; prev?: T; at?: number };

export function useLive<T>(key: string | null, fn: () => Promise<T>, refreshMs?: number): [Live<T>, () => void] {
  const [s, setS] = useState<Live<T>>({ status: 'idle' });
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    if (!key) {
      setS({ status: 'idle' });
      return;
    }
    let alive = true;
    setS((p) => ({ status: 'loading', ...(p.status === 'ok' ? { prev: p.data, at: p.at } : {}) }));
    fnRef.current().then(
      (data) => alive && setS({ status: 'ok', data, at: Date.now() }),
      (e) => alive && setS((p) => ({ status: 'error', error: shortErr(e), ...(p.status === 'loading' && p.prev !== undefined ? { prev: p.prev, at: p.at } : {}) })),
    );
    let t: number | undefined;
    if (refreshMs) t = window.setTimeout(() => setTick((x) => x + 1), refreshMs);
    return () => {
      alive = false;
      if (t) window.clearTimeout(t);
    };
  }, [key, tick, refreshMs]);
  return [s, () => setTick((x) => x + 1)];
}

export function shortErr(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split('\n')[0]!.slice(0, 160);
}

export function useNow(intervalMs = 1000, active = true): number {
  const [n, setN] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setN(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, active]);
  return n;
}
