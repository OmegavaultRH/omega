/** Tiny HTTP toolkit: router with path params, per-IP token bucket, uniform errors, redacting access log. */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ZodType } from 'zod';

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  /** Route template (e.g. /v1/epochs/:id/proof/:address) — the only path form ever logged. */
  route: string;
}

export type Handler = (ctx: Ctx) => Promise<Reply> | Reply;

export interface Reply {
  status?: number;
  body: unknown;
  /** text/csv etc. — body must then be a string. */
  contentType?: string;
  headers?: Record<string, string>;
  /** Cache policy: seconds (public) or 'no-store'. */
  cache?: number | 'no-store';
}

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface Route {
  method: string;
  template: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  routes: Route[] = [];
  get(template: string, handler: Handler): this {
    const keys: string[] = [];
    const re = new RegExp(
      '^' +
        template.replace(/[.]/g, '\\.').replace(/:([a-zA-Z]+)/g, (_m, k: string) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '$',
    );
    this.routes.push({ method: 'GET', template, re, keys, handler });
    return this;
  }
  match(method: string, path: string): { route: Route; params: Record<string, string> } | 'method_not_allowed' | null {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]!);
        } catch {
          throw new HttpError(400, 'invalid_request', 'malformed percent-encoding in path');
        }
      });
      return { route: r, params };
    }
    return pathMatched ? 'method_not_allowed' : null;
  }
}

/**
 * Per-key token bucket with idle eviction. Memory and CPU are bounded under key spraying: the idle sweep runs at
 * most once per second (it used to run on every request once 10k keys existed — O(n) per request), and the map
 * never holds more than `maxKeys` buckets (oldest-first eviction).
 */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();
  private lastSweep = -Infinity;
  rps: number;
  burst: number;
  now: () => number;
  maxKeys: number;
  constructor(rps: number, burst: number, now: () => number = () => Date.now(), maxKeys = 50_000) {
    this.rps = rps;
    this.burst = burst;
    this.now = now;
    this.maxKeys = maxKeys;
  }
  get size(): number {
    return this.buckets.size;
  }
  take(key: string, cost = 1): { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number } {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= 10_000 && t - this.lastSweep >= 1_000) this.evict(t);
      while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
      b = { tokens: this.burst, last: t };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((t - b.last) / 1000) * this.rps);
    b.last = t;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, remaining: Math.floor(b.tokens) };
    }
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((cost - b.tokens) / this.rps)) };
  }
  private evict(t: number) {
    this.lastSweep = t;
    for (const [k, b] of this.buckets) if (t - b.last > 60_000) this.buckets.delete(k);
  }
}

export function parseQuery<T>(schema: ZodType<T>, url: URL): T {
  const obj: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (k in obj) throw new HttpError(400, 'invalid_request', `duplicate query parameter '${k}'`);
    obj[k] = v;
  }
  const r = schema.safeParse(obj);
  if (!r.success) throw new HttpError(400, 'invalid_request', r.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '));
  return r.data;
}

export function parseParams<T>(schema: ZodType<T>, params: Record<string, string>): T {
  const r = schema.safeParse(params);
  if (!r.success) throw new HttpError(400, 'invalid_request', r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

export const newRequestId = () => randomUUID();

export function jsonBody(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
}

// Whitespace, controls and invisible format characters that spreadsheets may skip before reading a formula.
const CSV_LEADING_SKIP = /^[\s\u0000-\u001f\u007f\u00a0\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]+/;
// Formula triggers, including the full-width forms some spreadsheet locales accept.
const CSV_FORMULA = /^[=+\-@\uff1d\uff0b\uff0d\uff20]/;

export function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Quote always; neutralise spreadsheet formula injection (OWASP: prefix a single quote).
  const lead = s.match(CSV_LEADING_SKIP)?.[0] ?? '';
  const safe = /^[\t\r\n]/.test(s) || CSV_FORMULA.test(s.slice(lead.length)) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [cols.map(csvCell).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';
}
