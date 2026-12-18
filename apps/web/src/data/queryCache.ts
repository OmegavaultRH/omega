/**
 * Small query cache with freshness. Every successful entry records when it was observed, from which source
 * (RPC host / API) and at which block, so the UI can print "block 1,234 · rpc.host · 12 s ago" next to data.
 *
 * - In-flight requests are de-duplicated per key.
 * - `invalidate(prefix)` bumps a generation: results of requests started before it are discarded, so a quote
 *   that was in flight when the wallet changed chain can never land in the UI.
 * - A request that takes longer than `slowMs` is flagged `slow` (designed "slow RPC" state) without failing.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { classifyError, type OmegaErrorCode } from '@omega/domain';

export interface Fresh<T> {
  data: T;
  /** Provenance: RPC host, API base, or 'local'. */
  source: string;
  block?: bigint;
}

export type QueryStatus = 'idle' | 'loading' | 'success' | 'error';

export interface QueryState<T> {
  status: QueryStatus;
  data?: T;
  source?: string;
  block?: bigint;
  updatedAt?: number;
  error?: string;
  errorCode?: OmegaErrorCode;
  /** `name` of the thrown error (e.g. 'NoRouteError'), so a screen can tell "no answer" from "something broke". */
  errorName?: string;
  /** A request is running (initial load or refresh). */
  fetching: boolean;
  /** The running request exceeded slowMs. */
  slow: boolean;
  startedAt?: number;
}

export interface FetchOptions {
  slowMs?: number;
  timeoutMs?: number;
  /** Return cached data when younger than this. */
  maxAgeMs?: number;
  force?: boolean;
}

const IDLE: QueryState<never> = Object.freeze({ status: 'idle', fetching: false, slow: false }) as QueryState<never>;

interface Entry {
  state: QueryState<unknown>;
  gen: number;
  inflight?: Promise<void>;
  subs: Set<() => void>;
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`request timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

export class QueryCache {
  private entries = new Map<string, Entry>();
  private globalSubs = new Set<() => void>();
  constructor(private readonly now: () => number = Date.now) {}

  private entry(key: string): Entry {
    let e = this.entries.get(key);
    if (!e) {
      e = { state: IDLE, gen: 0, subs: new Set() };
      this.entries.set(key, e);
    }
    return e;
  }

  get<T>(key: string): QueryState<T> {
    return (this.entries.get(key)?.state ?? IDLE) as QueryState<T>;
  }

  private setState(key: string, e: Entry, patch: Partial<QueryState<unknown>>) {
    e.state = { ...e.state, ...patch };
    for (const cb of [...e.subs]) cb();
    for (const cb of [...this.globalSubs]) cb();
  }

  subscribe(key: string, cb: () => void): () => void {
    const e = this.entry(key);
    e.subs.add(cb);
    return () => e.subs.delete(cb);
  }

  /** Subscribe to every change (proof tape / freshness list). */
  subscribeAll(cb: () => void): () => void {
    this.globalSubs.add(cb);
    return () => this.globalSubs.delete(cb);
  }

  /** Snapshot of all successful entries for freshness display. */
  snapshot(): { key: string; state: QueryState<unknown> }[] {
    return [...this.entries.entries()].filter(([, e]) => e.state.status !== 'idle').map(([key, e]) => ({ key, state: e.state }));
  }

  fetch<T>(key: string, fn: () => Promise<Fresh<T>>, opts: FetchOptions = {}): Promise<void> {
    const e = this.entry(key);
    const st = e.state;
    if (!opts.force && st.status === 'success' && opts.maxAgeMs !== undefined && st.updatedAt !== undefined && this.now() - st.updatedAt < opts.maxAgeMs) {
      return Promise.resolve();
    }
    if (e.inflight && !opts.force) return e.inflight;
    const gen = e.gen;
    const startedAt = this.now();
    this.setState(key, e, { fetching: true, slow: false, startedAt, ...(st.status === 'idle' || st.status === 'error' ? { status: 'loading' as const } : {}) });
    const slowMs = opts.slowMs ?? 4_000;
    const slowTimer = setTimeout(() => {
      if (e.gen === gen && e.state.fetching) this.setState(key, e, { slow: true });
    }, slowMs);
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const run = opts.timeoutMs
      ? Promise.race([
          fn(),
          new Promise<never>((_, rej) => {
            timeoutTimer = setTimeout(() => rej(new TimeoutError(opts.timeoutMs!)), opts.timeoutMs);
          }),
        ])
      : fn();
    const p = run.then(
      (res) => {
        if (e.gen !== gen) return; // invalidated while in flight: discard
        this.setState(key, e, { status: 'success', data: res.data, source: res.source, block: res.block, updatedAt: this.now(), fetching: false, slow: false, error: undefined, errorCode: undefined, errorName: undefined });
      },
      (err: unknown) => {
        if (e.gen !== gen) return;
        const message = err instanceof Error ? err.message : String(err);
        this.setState(key, e, { status: 'error', error: message.slice(0, 300), errorCode: err instanceof TimeoutError ? 'slow_rpc' : classifyError(err), errorName: err instanceof Error ? err.name : undefined, fetching: false, slow: false });
      },
    ).finally(() => {
      clearTimeout(slowTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (e.inflight === p) e.inflight = undefined;
    });
    e.inflight = p;
    return p;
  }

  /** Drop entries whose key starts with prefix; in-flight results for them are discarded. */
  invalidate(prefix: string): number {
    let n = 0;
    for (const [key, e] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      e.gen++;
      e.inflight = undefined;
      this.setState(key, e, { status: 'idle', data: undefined, source: undefined, block: undefined, updatedAt: undefined, error: undefined, errorCode: undefined, errorName: undefined, fetching: false, slow: false });
      n++;
    }
    return n;
  }

  private pokeSubs = new Set<(prefix: string) => void>();
  /** Ask every mounted query whose key starts with prefix to refetch now, keeping its data on screen meanwhile. */
  poke(prefix: string): void {
    for (const cb of [...this.pokeSubs]) cb(prefix);
  }
  onPoke(cb: (prefix: string) => void): () => void {
    this.pokeSubs.add(cb);
    return () => this.pokeSubs.delete(cb);
  }

  ageMs(key: string): number | undefined {
    const u = this.get(key).updatedAt;
    return u === undefined ? undefined : this.now() - u;
  }
}

export const queryCache = new QueryCache();

export interface UseQueryOptions extends FetchOptions {
  /** Re-fetch periodically while mounted and the tab is visible. */
  refetchMs?: number;
  enabled?: boolean;
}

export function useQuery<T>(key: string | null, fn: () => Promise<Fresh<T>>, opts: UseQueryOptions = {}, cache: QueryCache = queryCache): QueryState<T> & { refetch: () => void } {
  const k = key ?? '__disabled__';
  const state = useSyncExternalStore(
    (cb) => cache.subscribe(k, cb),
    () => cache.get<T>(k),
    () => cache.get<T>(k),
  );
  const enabled = key !== null && opts.enabled !== false;
  useEffect(() => {
    if (!enabled) return;
    void cache.fetch(k, fn, { maxAgeMs: opts.maxAgeMs ?? 15_000, slowMs: opts.slowMs, timeoutMs: opts.timeoutMs ?? 20_000 });
    const unpoke = cache.onPoke((prefix) => {
      if (k.startsWith(prefix)) void cache.fetch(k, fn, { force: true, slowMs: opts.slowMs, timeoutMs: opts.timeoutMs ?? 20_000 });
    });
    if (!opts.refetchMs) return unpoke;
    const t = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void cache.fetch(k, fn, { force: true, slowMs: opts.slowMs, timeoutMs: opts.timeoutMs ?? 20_000 });
    }, opts.refetchMs);
    return () => (clearInterval(t), unpoke());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [k, enabled, opts.refetchMs]);
  return { ...(enabled ? state : (IDLE as QueryState<T>)), refetch: () => void cache.fetch(k, fn, { force: true, slowMs: opts.slowMs, timeoutMs: opts.timeoutMs ?? 20_000 }) };
}
