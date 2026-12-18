/**
 * Client side of creator logos (browser, extension and React Native; no DOM APIs needed).
 *
 * Creator images are NEVER loaded from the creator's URL. The apps ask the Omega API
 * (`GET /v1/token-logo/:chain/:address`), which reads the launchpad metadata on chain, downloads the image with strict
 * limits, re-encodes it to a 128×128 PNG and refuses images that look like a verified logo. The answer is fetched
 * with `fetch` (CSP connect-src) and shown from a `data:` URL, so `img-src` stays `'self' data:`.
 *
 *  200 image/png → { status: 'image' }     shown with the "from the creator · not verified" mark
 *  404           → { status: 'none' }      identicon
 *  409           → { status: 'lookalike' } warning glyph (name, symbol or image resembles a verified token)
 *  429 / 503     → retried a few times after the server's Retry-After (bounded), then { status: 'error' }
 *  anything else → { status: 'error' }     identicon; asked again only after errorTtlMs (never in a loop)
 * Requests run at most `concurrency` at a time, so a long token list does not use up the API rate limit at once.
 */

export type CreatorLogo =
  | { status: 'image'; dataUrl: string; bytes: number }
  | { status: 'none' }
  | { status: 'lookalike'; resembles: string | null }
  | { status: 'error' };

/** Chains the API serves creator logos for (launchpad metadata is read on Robinhood Chain only). */
export const CREATOR_LOGO_CHAINS: readonly number[] = [4663];
/** The API returns 128×128 PNGs; anything bigger than this is refused client-side too. */
export const MAX_CREATOR_LOGO_BYTES = 96 * 1024;

export function creatorLogoEndpoint(apiBase: string, chainId: number, address: string): string {
  return `${apiBase.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/token-logo/${chainId}/${address.toLowerCase()}`;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export function base64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2]! + B64[((a & 3) << 4) | ((b ?? 0) >> 4)]! + (b === undefined ? '=' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)]!) + (c === undefined ? '=' : B64[c & 63]!);
  }
  return out;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (b: Uint8Array) => b.length > 8 && PNG_MAGIC.every((x, i) => b[i] === x);

type FetchLike = (url: string, init?: { signal?: AbortSignal; credentials?: 'omit'; referrerPolicy?: 'no-referrer'; headers?: Record<string, string> }) => Promise<{ status: number; headers: { get(k: string): string | null }; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown> }>;

export interface CreatorLogoClientOptions {
  apiBase: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Max entries kept in memory (default 300). */
  maxEntries?: number;
  /** Requests in flight at once (default 4). */
  concurrency?: number;
  /** An 'error' answer is forgotten after this long, so the picture can load later (default 60 s). */
  errorTtlMs?: number;
  /** Retries after 429 / 503 (default 3), waiting Retry-After seconds (capped at 8 s; default 1.5 s × attempt). */
  retries?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class CreatorLogoClient {
  readonly apiBase: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxEntries: number;
  private readonly cache = new Map<string, CreatorLogo>();
  private readonly errorAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<CreatorLogo>>();
  private readonly concurrency: number;
  private readonly errorTtlMs: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(o: CreatorLogoClientOptions) {
    this.apiBase = o.apiBase;
    this.fetchImpl = o.fetch ?? ((url, init) => (globalThis.fetch as unknown as FetchLike)(url, init));
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.maxEntries = o.maxEntries ?? 300;
    this.concurrency = Math.max(1, o.concurrency ?? 4);
    this.errorTtlMs = o.errorTtlMs ?? 60_000;
    this.retries = o.retries ?? 3;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? (() => Date.now());
  }

  /** Cached answer, if any (synchronous, for first render). An expired 'error' is not returned. */
  peek(chainId: number, address: string): CreatorLogo | undefined {
    const k = `${chainId}:${address.toLowerCase()}`;
    const hit = this.cache.get(k);
    if (hit?.status === 'error' && this.now() - (this.errorAt.get(k) ?? 0) >= this.errorTtlMs) {
      this.cache.delete(k);
      this.errorAt.delete(k);
      return undefined;
    }
    return hit;
  }

  get(chainId: number, address: string): Promise<CreatorLogo> {
    const k = `${chainId}:${address.toLowerCase()}`;
    const hit = this.peek(chainId, address);
    if (hit) return Promise.resolve(hit);
    if (!CREATOR_LOGO_CHAINS.includes(chainId) || !/^0x[0-9a-fA-F]{40}$/.test(address)) return Promise.resolve(this.put(k, { status: 'none' }));
    const running = this.inflight.get(k);
    if (running) return running;
    const p = this.slot(() => this.loadWithRetry(chainId, address))
      .catch((): CreatorLogo => ({ status: 'error' }))
      .then((r) => {
        this.inflight.delete(k);
        return this.put(k, r);
      });
    this.inflight.set(k, p);
    return p;
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private async loadWithRetry(chainId: number, address: string): Promise<CreatorLogo> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.load(chainId, address);
      if (r.status !== 'busy') return r;
      if (attempt >= this.retries) return { status: 'error' };
      await this.sleep(r.retryAfterMs ?? 1500 * (attempt + 1));
    }
  }

  private put(k: string, v: CreatorLogo): CreatorLogo {
    this.cache.delete(k);
    if (v.status === 'error') this.errorAt.set(k, this.now());
    else this.errorAt.delete(k);
    while (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(k, v);
    return v;
  }

  private async load(chainId: number, address: string): Promise<CreatorLogo | { status: 'busy'; retryAfterMs: number | null }> {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), this.timeoutMs) : null;
    try {
      const res = await this.fetchImpl(creatorLogoEndpoint(this.apiBase, chainId, address), { ...(ctl ? { signal: ctl.signal } : {}), credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'image/png, application/json' } });
      if (res.status === 404) return { status: 'none' };
      if (res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get('retry-after'));
        return { status: 'busy', retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(8, ra) * 1000 : null };
      }
      if (res.status === 409) {
        const body = (await res.json().catch(() => null)) as { error?: { details?: { resembles?: unknown } } } | null;
        const r = body?.error?.details?.resembles;
        return { status: 'lookalike', resembles: typeof r === 'string' ? r.slice(0, 32) : null };
      }
      if (res.status !== 200) return { status: 'error' };
      if (!/^image\/png\b/i.test(res.headers.get('content-type') ?? '')) return { status: 'error' };
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_CREATOR_LOGO_BYTES || !isPng(bytes)) return { status: 'error' };
      return { status: 'image', dataUrl: `data:image/png;base64,${base64(bytes)}`, bytes: bytes.length };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
