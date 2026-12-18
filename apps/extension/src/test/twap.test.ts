import { describe, expect, it } from 'vitest';
import { summarizeTwap, type TwapHopCheck } from '@omega/chain';
import { twapAllows, twapDisplay } from '../ui/lib/twap.ts';

const base = { pool: '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a', tokenIn: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', tokenOut: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', fee: 500, thresholdBps: 200, windowSeconds: 1800 } as const;
const hop = (over: Partial<TwapHopCheck>): TwapHopCheck => ({ ...base, status: 'ok', deviationBps: 5, userDeviationBps: -5, againstUser: true, ...over });

describe('extension average-price check (round 4)', () => {
  it('a push against the user is shown in the review and needs “continue anyway”', () => {
    const t = summarizeTwap([hop({ status: 'warn', deviationBps: 734, userDeviationBps: -734 })], 0);
    const d = twapDisplay(t);
    expect(d.priceCheck).toBe('Moved: 7.3% worse for you than the 30-minute average');
    expect(d.priceWarning).toMatch(/^The price just moved against you\. The pool price is 7\.3% worse for you than its 30-minute average\. Someone may have pushed it/);
    expect(twapAllows(t, false).allowed).toBe(false);
    expect(twapAllows(t, true).allowed).toBe(true);
  });
  it('normal prices and unreadable averages do not block, and are never called safe', () => {
    const ok = summarizeTwap([hop({})], 0);
    expect(twapDisplay(ok)).toEqual({ priceCheck: '0.1% worse for you than the 30-minute average' });
    expect(twapAllows(ok, false).allowed).toBe(true);
    const na = summarizeTwap([hop({ status: 'unavailable', reason: 'x' })], 0);
    expect(twapDisplay(na).priceCheck).toBe('Couldn’t check');
    expect(twapAllows(na, false).allowed).toBe(true);
    expect(JSON.stringify([twapDisplay(ok), twapDisplay(na)])).not.toMatch(/safe|protect/i);
    expect(twapDisplay(undefined)).toEqual({});
  });
});
