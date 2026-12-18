/** Token bucket per sender key. In-memory: an SW restart refills buckets, which pages cannot trigger on demand. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly capacity: number, private readonly refillPerSec: number, private readonly now: () => number) {}
  take(key: string, cost = 1): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    const tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    if (tokens < cost) {
      this.buckets.set(key, { tokens, at: t });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - cost, at: t });
    if (this.buckets.size > 500) this.buckets.delete(this.buckets.keys().next().value!);
    return true;
  }
}
