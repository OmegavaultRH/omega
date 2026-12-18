import { describe, expect, it } from 'vitest';
import { summarizeTwap, type TwapHopCheck } from '@omega/chain';
import { twapAllows, twapView } from '../src/lib/anyToken';

const base = { pool: '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a', tokenIn: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', tokenOut: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', fee: 500, thresholdBps: 200, windowSeconds: 1800 } as const;
const hop = (over: Partial<TwapHopCheck>): TwapHopCheck => ({ ...base, status: 'ok', deviationBps: 3, userDeviationBps: 3, againstUser: false, ...over });

describe('phone average-price check (round 4)', () => {
  it('a price pushed against you shows a warning and needs “Continue anyway”', () => {
    const t = summarizeTwap([hop({ status: 'warn', deviationBps: 1210, userDeviationBps: -1210, againstUser: true })], 0);
    const v = twapView(t);
    expect(v.row).toEqual({ label: 'Average price (30 min)', value: 'Moved: 12% worse for you than the 30-minute average' });
    expect(v.note).toMatchObject({ tone: 'signal', title: 'The price just moved against you' });
    expect(v.note!.body).toContain('Someone may have pushed it');
    expect(v.needsConfirm).toBe(true);
    expect(twapAllows(t, false).allowed).toBe(false);
    expect(twapAllows(t, true).allowed).toBe(true);
  });
  it('normal, favourable and unreadable prices never block and are never called safe', () => {
    const ok = summarizeTwap([hop({})], 0);
    expect(twapView(ok)).toMatchObject({ row: { value: '0.0% better for you than the 30-minute average' }, note: null, needsConfirm: false });
    const fav = summarizeTwap([hop({ status: 'warn', deviationBps: 600, userDeviationBps: 600 })], 0);
    expect(twapView(fav).note?.tone).toBe('info');
    expect(twapAllows(fav, false).allowed).toBe(true);
    const na = summarizeTwap([hop({ status: 'unavailable', reason: 'The pool does not keep enough price history to compare with.' })], 0);
    expect(twapView(na).note?.title).toBe('Couldn’t check the average price');
    expect(twapAllows(na, false).allowed).toBe(true);
    expect(JSON.stringify([twapView(ok), twapView(na), twapView(fav)])).not.toMatch(/\bsafe\b|protect/i);
  });
});
