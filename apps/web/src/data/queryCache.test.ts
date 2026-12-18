import { describe, expect, it, vi } from 'vitest';
import { QueryCache } from './queryCache.ts';

describe('QueryCache', () => {
  it('records data with source, block and observation time', async () => {
    let t = 1_000;
    const c = new QueryCache(() => t);
    await c.fetch('a', async () => ({ data: 42, source: 'rpc.example', block: 7n }));
    const s = c.get<number>('a');
    expect(s).toMatchObject({ status: 'success', data: 42, source: 'rpc.example', block: 7n, updatedAt: 1_000, fetching: false });
    t = 6_000;
    expect(c.ageMs('a')).toBe(5_000);
  });

  it('keeps the error name, so a screen can show "no route" as an answer, and clears it on success', async () => {
    const c = new QueryCache();
    const { NoRouteError } = await import('@omega/chain');
    await c.fetch('q', async () => {
      throw new NoRouteError('No pool can fill this amount for this pair. Try another amount or another token.');
    }).catch(() => undefined);
    expect(c.get('q')).toMatchObject({ status: 'error', errorName: 'NoRouteError', errorCode: 'unknown', error: 'No pool can fill this amount for this pair. Try another amount or another token.' });
    await c.fetch('q', async () => ({ data: 1, source: 's' }), { force: true });
    expect(c.get('q').errorName).toBeUndefined();
  });

  it('de-duplicates in-flight requests per key', async () => {
    const c = new QueryCache();
    const fn = vi.fn(async () => ({ data: 1, source: 's' }));
    await Promise.all([c.fetch('k', fn), c.fetch('k', fn), c.fetch('k', fn)]);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('serves fresh cache within maxAge and refetches when forced', async () => {
    const c = new QueryCache();
    const fn = vi.fn(async () => ({ data: 1, source: 's' }));
    await c.fetch('k', fn);
    await c.fetch('k', fn, { maxAgeMs: 60_000 });
    expect(fn).toHaveBeenCalledTimes(1);
    await c.fetch('k', fn, { force: true });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('discards results of a request that was in flight when the key was invalidated (wallet changed chain)', async () => {
    const c = new QueryCache();
    let release!: (v: { data: string; source: string }) => void;
    const p = c.fetch('quote:swap:x', () => new Promise<any>((r) => (release = r)));
    expect(c.get('quote:swap:x').status).toBe('loading');
    expect(c.invalidate('quote:')).toBe(1);
    release({ data: 'old quote', source: 's' });
    await p;
    expect(c.get('quote:swap:x').status).toBe('idle');
    expect(c.get('quote:swap:x').data).toBeUndefined();
  });

  it('flags slow requests without failing them, and classifies timeouts as slow_rpc', async () => {
    vi.useFakeTimers();
    const c = new QueryCache();
    let release!: (v: { data: number; source: string }) => void;
    const p = c.fetch('slow', () => new Promise<any>((r) => (release = r)), { slowMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(c.get('slow').slow).toBe(true);
    release({ data: 1, source: 's' });
    await p;
    expect(c.get('slow')).toMatchObject({ status: 'success', slow: false });
    const q = c.fetch('to', () => new Promise<any>(() => undefined), { timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(250);
    await q;
    expect(c.get('to')).toMatchObject({ status: 'error', errorCode: 'slow_rpc' });
    vi.useRealTimers();
  });

  it('maps wallet rejections and keeps previous data visible while refreshing', async () => {
    const c = new QueryCache();
    await c.fetch('e', async () => {
      throw Object.assign(new Error('User rejected the request'), { code: 4001 });
    });
    expect(c.get('e').errorCode).toBe('user_rejected');
    await c.fetch('d', async () => ({ data: 'v1', source: 's' }));
    let release!: (v: { data: string; source: string }) => void;
    const p = c.fetch('d', () => new Promise<any>((r) => (release = r)), { force: true });
    expect(c.get('d')).toMatchObject({ status: 'success', data: 'v1', fetching: true });
    release({ data: 'v2', source: 's' });
    await p;
    expect(c.get('d').data).toBe('v2');
  });
});
