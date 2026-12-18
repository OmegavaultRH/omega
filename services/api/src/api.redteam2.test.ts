/**
 * Red-team round 2 for the public API. In-process servers on
 * ephemeral ports with in-memory databases only. Each test failed against the code before the fix.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server, IncomingMessage } from 'node:http';
import { openDb, dataVersion, type Db } from '@omega/indexer';
import { createApiServer, clientKey, memoHandler, type ApiConfig } from './server.ts';
import * as D from './data.ts';

const T0 = '2026-12-14T00:00:00Z';
const HL = '0x00000000000000000000000000000000000000a1';
function seed(db: Db, n: number) {
  db.exec(`INSERT INTO sources VALUES ('hl', 31337, '${HL}', 'RobinhoodLocker', 'hoodlock', 1, 1);
           INSERT INTO checkpoints VALUES ('hl', ${n + 10}, '0xaa', ${n + 10}, '${T0}', 'finalized_tag');`);
  const ins = db.prepare('INSERT INTO events VALUES (31337, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < n; i++)
    ins.run(`0xb${i}`, `0xt${i}`, i + 1, 1_700_000_000 + i, HL, 'hl', 'RobinhoodLocker', 'Locked', JSON.stringify({ id: String(i), owner: HL, token: HL, amount: '1', unlockTime: '1900000000' }));
  db.exec('COMMIT');
}

/** Wraps a DB so every prepared SQL string is recorded. */
function spy(db: Db): { db: Db; sql: string[] } {
  const sql: string[] = [];
  const proxy = new Proxy(db, {
    get(t, k) {
      if (k === 'prepare') return (s: string) => (sql.push(s), t.prepare(s));
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return { db: proxy, sql };
}

const servers: Server[] = [];
async function start(db: Db, cfg: Partial<ApiConfig> = {}) {
  const s = createApiServer(db, { defaultChainId: 31337, chains: [31337], log: () => {}, ...cfg });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

let db: Db;
beforeAll(() => {
  db = openDb(':memory:');
  seed(db, 2_000);
});

describe('SVC-01 per-request full scans', () => {
  it('the freshness header and provenance never count events (that was a full scan of `events` on every request)', () => {
    const s = spy(db);
    D.freshness(s.db, 31337);
    D.provenance(s.db, 31337, ['RobinhoodLocker']);
    D.feeTable(s.db, 31337);
    D.contractRegistry(s.db);
    expect(s.sql.filter((q) => /COUNT\(\*\)[\s\S]*FROM events/i.test(q))).toEqual([]);
  });

  it('aggregate handlers are memoised while the indexed data is unchanged, and recomputed when it changes', () => {
    let t = 1_000_000;
    let calls = 0;
    const h = memoHandler(db, () => ({ body: { n: ++calls } }), () => t);
    const ctx = { url: new URL('http://x/v1/hoodlock/stats?chain=31337') } as never;
    expect(h(ctx).body).toEqual({ n: 1 });
    expect(h(ctx).body).toEqual({ n: 1 });
    expect(calls).toBe(1);
    // A different query is a different key.
    expect(h({ url: new URL('http://x/v1/hoodlock/stats') } as never).body).toEqual({ n: 2 });
    // Indexer moves a checkpoint: new data version, recomputed.
    const v0 = dataVersion(db);
    db.exec(`UPDATE checkpoints SET block_number = block_number + 1, updated_at = '2026-12-14T00:00:01Z' WHERE source_id = 'hl'`);
    expect(dataVersion(db)).not.toBe(v0);
    expect(h(ctx).body).toEqual({ n: 3 });
    // Never older than 5 s, even with unchanged data (generatedAt / ageSeconds stay honest).
    t += 5_001;
    expect(h(ctx).body).toEqual({ n: 4 });
    // Errors are never stored.
    let fail = true;
    const e = memoHandler(db, () => {
      if (fail) throw new Error('bad query');
      return { body: 'ok' };
    }, () => t);
    expect(() => e(ctx)).toThrow();
    fail = false;
    expect(e(ctx).body).toBe('ok');
  });

  it('a memoised reply does not carry the previous request\'s rate-limit header', async () => {
    const base = await start(db, { rateLimitRps: 0.001, rateLimitBurst: 10 });
    const a = await fetch(base + '/v1/hoodlock/stats');
    const b = await fetch(base + '/v1/hoodlock/stats');
    expect(a.status).toBe(200);
    expect(Number(b.headers.get('x-ratelimit-remaining'))).toBe(Number(a.headers.get('x-ratelimit-remaining')) - 1);
    expect(await b.json()).toEqual(await a.json());
  });

  it('a snapshot bundle is parsed once, not on every /proof request', () => {
    const d2 = openDb(':memory:');
    const bundle = { epoch: '1', epochStart: '0', epochEnd: '1', totalWeight: '1', weights: [], allocations: [], leaves: [{ account: HL, asset: HL, amount: '5', leaf: '0x01', proof: [] }], proposal: { totalEligibleWeight: '1' } };
    d2.prepare(`INSERT INTO epoch_snapshots VALUES (31337, ?, 1, 'computed', '0xr', '0xs', '1', 0, 1, '0xh', 'v', ?, ?)`).run(HL, JSON.stringify(bundle), T0);
    const s = spy(d2);
    for (let i = 0; i < 5; i++) expect(D.epochSnapshot(s.db, 31337, 1)?.leaves[0]?.amount).toBe(5n);
    expect(s.sql.filter((q) => /SELECT bundle/i.test(q)).length).toBe(1);
    // A newer snapshot for the same epoch replaces the cached one.
    d2.prepare(`INSERT INTO epoch_snapshots VALUES (31337, ?, 1, 'computed', '0xr2', '0xs2', '1', 0, 1, '0xh', 'v', ?, ?)`).run(HL, JSON.stringify({ ...bundle, leaves: [{ ...bundle.leaves[0], amount: '9' }] }), '2026-12-15T00:00:00Z');
    expect(D.epochSnapshot(d2, 31337, 1)?.leaves[0]?.amount).toBe(9n);
  });
});

const req = (remote: string, h: Record<string, string> = {}) => ({ headers: h, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

describe('SVC-02 client address behind the Railway edge', () => {
  it('API_CLIENT_IP_HEADER=x-real-ip keys on the header the edge overwrites, ignoring X-Forwarded-For', () => {
    const o = { ipHeader: 'x-real-ip' };
    expect(clientKey(req('10.0.0.1', { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.1.1.1, 100.64.0.2' }), true, o)).toBe('198.51.100.7');
    // Two different edge hops in X-Forwarded-For, same client: one bucket (the production symptom was two).
    expect(clientKey(req('10.0.0.1', { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '198.51.100.7, 100.64.0.3' }), true, o)).toBe('198.51.100.7');
    expect(clientKey(req('10.0.0.1', { 'x-real-ip': '2001:db8:1:2::9' }), true, o)).toBe('2001:db8:1:2::/64');
  });

  it('a missing or non-IP value never becomes the key (falls back to the socket peer)', () => {
    const o = { ipHeader: 'x-real-ip' };
    expect(clientKey(req('10.0.0.1'), true, o)).toBe('10.0.0.1');
    expect(clientKey(req('10.0.0.1', { 'x-real-ip': 'attacker-chosen-key' }), true, o)).toBe('10.0.0.1');
    expect(clientKey(req('10.0.0.1', { 'x-forwarded-for': 'x'.repeat(200) }), true)).toBe('10.0.0.1');
    expect(clientKey(req('10.0.0.1', { 'x-forwarded-for': '1.1.1.1, garbage' }), true)).toBe('10.0.0.1');
  });

  it('API_TRUST_PROXY_HOPS=2 skips one appended edge hop and still never reads client-controlled entries', () => {
    expect(clientKey(req('10.0.0.1', { 'x-forwarded-for': '6.6.6.6, 198.51.100.7, 100.64.0.2' }), true, { hops: 2 })).toBe('198.51.100.7');
    // Fewer entries than hops: the client could have written them all, so the peer is used.
    expect(clientKey(req('10.0.0.1', { 'x-forwarded-for': '100.64.0.2' }), true, { hops: 2 })).toBe('10.0.0.1');
    expect(clientKey(req('10.0.0.1', { 'x-forwarded-for': '198.51.100.7:51234, 100.64.0.2' }), true, { hops: 2 })).toBe('198.51.100.7');
  });

  it('end to end: rotating spoofed X-Forwarded-For and edge hops never mint fresh buckets with x-real-ip', async () => {
    const base = await start(db, { rateLimitRps: 0.001, rateLimitBurst: 2, trustProxy: true, clientIpHeader: 'x-real-ip' });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(base + '/v1/health', { headers: { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': `198.51.100.${i}, 100.64.0.${i}` } })).status);
    expect(codes).toEqual([200, 200, 429, 429]);
  });
});

describe('SVC-03 export amplification', () => {
  it('an export is built once per data version and shared by later downloads', async () => {
    const s = spy(db);
    const { buildRouter, DEFAULT_API_CONFIG } = await import('./server.ts');
    const r = buildRouter(s.db, { ...DEFAULT_API_CONFIG, defaultChainId: 31337, chains: [31337] });
    const m = r.match('GET', '/v1/export/hoodlock-events.json');
    if (!m || m === 'method_not_allowed') throw new Error('route');
    const run = () => m.route.handler({ url: new URL('http://x/v1/export/hoodlock-events.json?chain=31337'), params: m.params } as never) as { body: Buffer };
    const a = run();
    const b = run();
    expect(b.body).toBe(a.body); // same Buffer, not a rebuilt 35 MB string per request
    expect(s.sql.filter((q) => /FROM events/.test(q) && /RobinhoodLocker|contract = \?/.test(q)).length).toBe(1);
    expect(JSON.parse(a.body.toString()).items.length).toBe(2_000);
  });

  it('caps concurrent downloads (503 + Retry-After) instead of buffering unbounded responses', async () => {
    // Large enough (~9 MB) that the body cannot sit entirely in socket buffers while the client does not read.
    const big = openDb(':memory:');
    seed(big, 50_000);
    const base = await start(big, { rateLimitRps: 1_000, rateLimitBurst: 10_000, maxExportsInFlight: 1 });
    const { port } = new URL(base);
    // Hold one download open: read only the headers, never drain the body.
    const { request } = await import('node:http');
    const held = await new Promise<import('node:http').IncomingMessage>((resolve) => request({ host: '127.0.0.1', port, path: '/v1/export/hoodlock-events.csv' }, resolve).end());
    held.pause();
    const r = await fetch(base + '/v1/export/hoodlock-events.json');
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('5');
    held.destroy();
    await new Promise((res) => setTimeout(res, 100));
    expect((await fetch(base + '/v1/export/hoodlock-events.json')).status).toBe(200);
    // Plain reads are never blocked by the export cap.
    expect((await fetch(base + '/v1/meta')).status).toBe(200);
  });
});
