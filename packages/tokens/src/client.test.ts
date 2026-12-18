import { describe, expect, it, vi } from 'vitest';
import { base64, CreatorLogoClient, creatorLogoEndpoint } from './client.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const A = '0x98f6d4e73659b91b5244e2b26b0942689664417b';
const res = (status: number, body: Uint8Array | object, type = 'image/png') => ({
  status,
  headers: { get: (k: string) => (k === 'content-type' ? type : null) },
  arrayBuffer: async (): Promise<ArrayBuffer> => (body instanceof Uint8Array ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) : new ArrayBuffer(0)),
  json: async () => body,
});

describe('CreatorLogoClient', () => {
  it('builds the endpoint on the API, never the creator URL', () => {
    expect(creatorLogoEndpoint('https://api.omegavault.tech', 4663, A.toUpperCase().replace('0X', '0x'))).toBe(`https://api.omegavault.tech/v1/token-logo/4663/${A}`);
    expect(creatorLogoEndpoint('https://api.omegavault.tech/v1/', 4663, A)).toBe(`https://api.omegavault.tech/v1/token-logo/4663/${A}`);
  });

  it('maps API answers and caches them (one request per token)', async () => {
    const f = vi.fn(async (_url: string, _init?: unknown) => res(200, PNG));
    const c = new CreatorLogoClient({ apiBase: 'https://api.example', fetch: f });
    const [a, b] = await Promise.all([c.get(4663, A), c.get(4663, A)]);
    expect(a).toEqual({ status: 'image', dataUrl: `data:image/png;base64,${base64(PNG)}`, bytes: PNG.length });
    expect(b).toBe(a);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]![1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(c.peek(4663, A)).toBe(a);
  });

  it('404 → none, 409 → lookalike, other / non-PNG / oversized → error', async () => {
    const run = async (r: ReturnType<typeof res>) => new CreatorLogoClient({ apiBase: 'x', fetch: async () => r }).get(4663, A);
    expect(await run(res(404, {}, 'application/json'))).toEqual({ status: 'none' });
    expect(await run(res(409, { error: { details: { resembles: 'USDG' } } }, 'application/json'))).toEqual({ status: 'lookalike', resembles: 'USDG' });
    expect(await run(res(500, {}, 'application/json'))).toEqual({ status: 'error' });
    expect(await run(res(200, new TextEncoder().encode('<svg/>'), 'image/png'))).toEqual({ status: 'error' });
    expect(await run(res(200, PNG, 'image/svg+xml'))).toEqual({ status: 'error' });
    expect(await run(res(200, new Uint8Array(200 * 1024).fill(1).map((x, i) => (i < 8 ? PNG[i]! : x)), 'image/png'))).toEqual({ status: 'error' });
    expect(await new CreatorLogoClient({ apiBase: 'x', fetch: async () => Promise.reject(new Error('down')) }).get(4663, A)).toEqual({ status: 'error' });
  });

  it('never asks for other chains or malformed addresses', async () => {
    const f = vi.fn();
    const c = new CreatorLogoClient({ apiBase: 'x', fetch: f });
    expect(await c.get(1, A)).toEqual({ status: 'none' });
    expect(await c.get(4663, 'native')).toEqual({ status: 'none' });
    expect(await c.get(4663, '0x123')).toEqual({ status: 'none' });
    expect(f).not.toHaveBeenCalled();
  });

  it('429 / 503: waits Retry-After and retries (bounded), then error', async () => {
    const busy = (ra: string | null) => ({ ...res(429, {}, 'application/json'), headers: { get: (k: string) => (k === 'retry-after' ? ra : 'application/json') } });
    const sleeps: number[] = [];
    let n = 0;
    const f = vi.fn(async () => (++n < 3 ? busy('2') : res(200, PNG)));
    const c = new CreatorLogoClient({ apiBase: 'x', fetch: f, sleep: async (ms) => void sleeps.push(ms) });
    expect((await c.get(4663, A)).status).toBe('image');
    expect(sleeps).toEqual([2000, 2000]);
    const g = vi.fn(async () => busy(null));
    const d = new CreatorLogoClient({ apiBase: 'x', fetch: g, retries: 2, sleep: async () => {} });
    expect(await d.get(4663, A)).toEqual({ status: 'error' });
    expect(g).toHaveBeenCalledTimes(3);
  });

  it('an error is forgotten after errorTtlMs, so the picture can load later', async () => {
    let t = 0;
    let ok = false;
    const f = vi.fn(async () => (ok ? res(200, PNG) : res(500, {}, 'application/json')));
    const c = new CreatorLogoClient({ apiBase: 'x', fetch: f, now: () => t, errorTtlMs: 1000 });
    expect(await c.get(4663, A)).toEqual({ status: 'error' });
    expect(await c.get(4663, A)).toEqual({ status: 'error' });
    expect(f).toHaveBeenCalledTimes(1);
    ok = true;
    t = 1000;
    expect(c.peek(4663, A)).toBeUndefined();
    expect((await c.get(4663, A)).status).toBe('image');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('runs at most `concurrency` requests at once', async () => {
    let live = 0;
    let peak = 0;
    const f = vi.fn(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      return res(404, {}, 'application/json');
    });
    const c = new CreatorLogoClient({ apiBase: 'x', fetch: f, concurrency: 3 });
    const addrs = Array.from({ length: 10 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
    await Promise.all(addrs.map((a) => c.get(4663, a)));
    expect(f).toHaveBeenCalledTimes(10);
    expect(peak).toBe(3);
  });

  it('base64 matches Buffer', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100]) {
      const b = new Uint8Array(n).map((_, i) => (i * 37) & 255);
      expect(base64(b)).toBe(Buffer.from(b).toString('base64'));
    }
  });
});
