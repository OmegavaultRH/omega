/**
 * Per-client token bucket and client key, the same rules as the public API (services/api: red team API-01, API-02,
 * SVC-02): memory bounded under key spraying, IPv6 keyed per /64, and a client-IP header used only when the operator
 * names one that the edge overwrites. Anything that does not parse as an IP address falls back to the socket peer,
 * so a client can never choose its own bucket.
 */
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();
  private lastSweep = -Infinity;
  readonly rps: number;
  readonly burst: number;
  private readonly now: () => number;
  private readonly maxKeys: number;
  constructor(rps: number, burst: number, now: () => number = Date.now, maxKeys = 50_000) {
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

/** IPv4 address, or the /64 prefix of an IPv6 address (one host usually controls a whole /64). */
export function normalizeIp(ip: string): string {
  const a = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  if (v4) return v4[1]!;
  if (!a.includes(':')) return a;
  const [head = '', tail = ''] = a.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * Rate-limit key. `ipHeader` (e.g. `x-real-ip`): a header the trusted edge OVERWRITES with the client address; its
 * last value is used when it is an IP address, otherwise the socket peer. Without it: the socket peer only
 * (X-Forwarded-For is never trusted here).
 */
export function clientKey(req: IncomingMessage, ipHeader?: string): string {
  const peer = () => normalizeIp(req.socket.remoteAddress ?? 'unknown');
  if (!ipHeader) return peer();
  const raw = req.headers[ipHeader.toLowerCase()];
  const last = (Array.isArray(raw) ? raw.join(',') : raw)?.split(',').map((x) => x.trim()).pop();
  const a = last?.replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
  return a && isIP(a) ? normalizeIp(a) : peer();
}
