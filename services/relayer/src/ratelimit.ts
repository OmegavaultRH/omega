/** In-memory token bucket keyed by an arbitrary string (IP, token hash). */
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Rate-limit key for a client address (red team RT-14). IPv4-mapped IPv6 is folded to IPv4, and IPv6 is keyed by
 * its /64 prefix: a single host usually controls a whole /64, so per-address keys would let it mint a fresh bucket
 * per request.
 */
export function rateKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) a = mapped[1]!;
  if (isIPv4(a)) return `v4:${a}`;
  if (!isIPv6(a)) return `raw:${a}`;
  const [head = '', tail = ''] = a.split('::') as [string, string?];
  const h = head ? head.split(':') : [];
  const tl = a.includes('::') ? (tail ? tail.split(':') : []) : [];
  if (tl.some((g) => g.includes('.')) || h.some((g) => g.includes('.'))) return `v6:${a}`; // embedded IPv4: rare, keep whole
  const groups = a.includes('::') ? [...h, ...Array(8 - h.length - tl.length).fill('0'), ...tl] : h;
  return `v6:${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;
  constructor(capacity: number, refillPerMs: number, now: () => number = Date.now, maxKeys = 10_000) {
    this.capacity = capacity;
    this.refillPerMs = refillPerMs;
    this.now = now;
    this.maxKeys = maxKeys;
  }

  get size(): number {
    return this.buckets.size;
  }

  private level(b: { tokens: number; at: number }, t: number): number {
    return Math.min(this.capacity, b.tokens + (t - b.at) * this.refillPerMs);
  }

  /**
   * Makes room for one new key without ever resetting a drained bucket (red team RT-14: the previous version
   * cleared every bucket once 10,000 keys existed, so spraying keys reset the attacker's own limit).
   * 1. drop buckets that have fully refilled (indistinguishable from a new key);
   * 2. else evict the oldest bucket that still has at least one token;
   * 3. else (table full of drained buckets) refuse the new key.
   */
  private makeRoom(t: number): boolean {
    for (const [k, b] of this.buckets) if (this.level(b, t) >= this.capacity) this.buckets.delete(k);
    if (this.buckets.size < this.maxKeys) return true;
    for (const [k, b] of this.buckets) {
      if (this.level(b, t) >= 1) {
        this.buckets.delete(k);
        return true;
      }
    }
    return false;
  }

  /** Returns 0 if allowed, else seconds until a token is available. */
  take(key: string): number {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys && !this.makeRoom(t)) {
        return Math.max(1, Math.ceil(1 / this.refillPerMs / 1000)); // fail closed, bounded memory
      }
      b = { tokens: this.capacity, at: t };
      this.buckets.set(key, b);
    }
    b.tokens = this.level(b, t);
    b.at = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / this.refillPerMs / 1000));
  }
}

export function perMinute(limit: number, now?: () => number): TokenBuckets {
  return new TokenBuckets(limit, limit / 60_000, now);
}
