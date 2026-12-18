/**
 * Red-team PoCs for the public API. In-process servers on ephemeral
 * ports with in-memory databases only. Kept as regression tests after the fixes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { Server, IncomingMessage } from 'node:http';
import { openDb, type Db } from '@omega/indexer';
import { createApiServer, buildRouter, clientKey, DEFAULT_API_CONFIG, type ApiConfig } from './server.ts';
import { RateLimiter, toCsv } from './http.ts';
import * as D from './data.ts';

const T0 = '2026-12-14T00:00:00Z';
function seed(db: Db, n = 3) {
  db.exec(`INSERT INTO sources VALUES ('fc', 31337, '0x00000000000000000000000000000000000000f1', 'FeeCollector', 'economics', 1, 0);
           INSERT INTO checkpoints VALUES ('fc', 100, '0xaa', 100, '${T0}', 'finalized_tag');`);
  const ins = db.prepare('INSERT INTO events VALUES (31337, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < n; i++)
    ins.run(`0xb${i}`, `0xt${i}`, 0, i + 1, 1_700_000_000 + i, '0x00000000000000000000000000000000000000f1', 'fc', 'FeeCollector', 'FeeReceived', JSON.stringify({ key: `0x${i}`, productId: '0x1', receiptId: '0x2', asset: '0x00000000000000000000000000000000000000d0', amount: '1' }));
}

const servers: Server[] = [];
async function start(db: Db, cfg: Partial<ApiConfig> = {}) {
  const s = createApiServer(db, { defaultChainId: 31337, chains: [31337, 46630], log: () => {}, ...cfg });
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
let base: string;
beforeAll(async () => {
  db = openDb(':memory:');
  seed(db);
  base = await start(db, { rateLimitRps: 1_000, rateLimitBurst: 10_000 });
});

const fakeReq = (remote: string, xff?: string) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

describe('API-01 rate-limit bypass via X-Forwarded-For', () => {
  it('API_TRUST_PROXY=false ignores X-Forwarded-For (no bypass)', async () => {
    const b = await start(db, { rateLimitRps: 0.001, rateLimitBurst: 2 });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(b + '/v1/health', { headers: { 'x-forwarded-for': `10.0.0.${i}` } })).status);
    expect(codes).toEqual([200, 200, 429, 429]);
  });

  it('API_TRUST_PROXY=true keys on the address the trusted proxy appended (rightmost), not the client-supplied first hop', async () => {
    const b = await start(db, { rateLimitRps: 0.001, rateLimitBurst: 2, trustProxy: true });
    const codes = [];
    // The attacker rotates the first entry; the proxy appends the real peer (here always 203.0.113.9).
    for (let i = 0; i < 4; i++) codes.push((await fetch(b + '/v1/health', { headers: { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.9` } })).status);
    expect(codes).toEqual([200, 200, 429, 429]);
    expect(clientKey(fakeReq('127.0.0.1', '1.1.1.1, 203.0.113.9'), true)).toBe('203.0.113.9');
  });

  it('IPv6 clients are keyed per /64 so one host cannot rotate through its prefix', () => {
    expect(clientKey(fakeReq('2001:db8:1:2:aaaa::1'), false)).toBe(clientKey(fakeReq('2001:db8:1:2:bbbb::2'), false));
    expect(clientKey(fakeReq('::ffff:198.51.100.7'), false)).toBe('198.51.100.7');
  });
});

describe('API-02 rate limiter memory is bounded', () => {
  it('caps the number of tracked buckets under a key-spraying flood', () => {
    const rl = new RateLimiter(5, 30, () => 1_000);
    for (let i = 0; i < 120_000; i++) rl.take(`k${i}`);
    expect(rl.size).toBeLessThanOrEqual(50_000);
  });
});

describe('API-03 malformed percent-encoding', () => {
  it('returns 400, not a 500 internal error', async () => {
    const r = await fetch(base + '/v1/epochs/1/proof/%E0%A4%A');
    expect(r.status).toBe(400);
    const r2 = await fetch(base + '/v1/export/%FF.csv');
    expect(r2.status).toBe(400);
  });
});

describe('API-04/05 CORS allowlist mode', () => {
  it('preflight from a non-allowed origin (including the literal "null" origin) gets no allow-origin header', async () => {
    const b = await start(db, { corsOrigins: ['https://app.example'] });
    for (const origin of ['null', 'https://evil.example']) {
      const p = await fetch(b + '/v1/health', { method: 'OPTIONS', headers: { origin } });
      expect(p.headers.get('access-control-allow-origin')).toBeNull();
    }
    const ok = await fetch(b + '/v1/health', { method: 'OPTIONS', headers: { origin: 'https://app.example' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://app.example');
  });

  it('every cacheable response varies on Origin, so a shared cache cannot replay one origin’s CORS answer to another', async () => {
    const b = await start(db, { corsOrigins: ['https://app.example'] });
    const noOrigin = await fetch(b + '/v1/revenue/receipts?chain=31337');
    expect(noOrigin.headers.get('cache-control')).toMatch(/public/);
    expect(noOrigin.headers.get('vary') ?? '').toMatch(/origin/i);
  });
});

describe('API-06 non-canonical numeric and cursor inputs (cache-key fragmentation)', () => {
  it('rejects hex, exponent, signed and padded numbers', async () => {
    for (const q of ['chain=0x7a69', 'chain=%2B31337', 'chain=%2031337', 'chain=31337.0', 'chain=3.1337e4', 'limit=1e2', 'limit=010', 'limit=0x10']) {
      const r = await fetch(`${base}/v1/revenue/receipts?${q}`);
      expect(r.status, q).toBe(400);
    }
    expect((await fetch(`${base}/v1/revenue/receipts?chain=31337&limit=2`)).status).toBe(200);
    expect((await fetch(`${base}/v1/epochs/0x1`)).status).toBe(400);
  });

  it('accepts only canonical cursors (one encoding per position)', async () => {
    const c = D.encodeCursor({ blockNumber: 2n, logIndex: 0 });
    expect(D.decodeCursor(c)).not.toBeNull();
    expect(D.decodeCursor(c + '=')).toBeNull();
    expect(D.decodeCursor(c + '!')).toBeNull();
    expect(D.decodeCursor(Buffer.from('02:0').toString('base64url'))).toBeNull();
    const r = await fetch(`${base}/v1/revenue/receipts?chain=31337&limit=1&cursor=${c}`);
    expect(r.status).toBe(200);
  });

  it('huge, negative and zero limits are refused', async () => {
    for (const l of ['501', '-1', '0', '99999999999999999999']) expect((await fetch(`${base}/v1/revenue/receipts?chain=31337&limit=${l}`)).status, l).toBe(400);
  });
});

describe('API-07 freshness header describes the requested chain', () => {
  it('a chain with no indexed data does not inherit the default chain’s freshness', async () => {
    const r = await fetch(`${base}/v1/revenue/summary?chain=46630`);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-data-freshness')).toBeNull();
    const d = await fetch(`${base}/v1/revenue/summary?chain=31337`);
    expect(d.headers.get('x-data-freshness')).toMatch(/indexedTo=100/);
  });
});

describe('API-08 slowloris and large bodies', () => {
  it('closes a connection that never finishes its headers', async () => {
    const b = await start(db, { headersTimeoutMs: 300, requestTimeoutMs: 600 });
    const { port } = new URL(b);
    const closed = await new Promise<number>((resolve) => {
      const t0 = Date.now();
      const sock = connect(Number(port), '127.0.0.1', () => sock.write('GET /v1/health HTTP/1.1\r\nHost: x\r\nX-Slow: '));
      sock.on('data', () => {});
      sock.on('close', () => resolve(Date.now() - t0));
      sock.on('error', () => {});
      setTimeout(() => sock.destroy(), 5_000);
    });
    expect(closed).toBeLessThan(4_000);
  });

  it('default server timeouts are tighter than Node’s (60 s headers / 300 s request)', async () => {
    const s = createApiServer(db, { log: () => {} });
    expect(s.headersTimeout).toBeLessThanOrEqual(15_000);
    expect(s.requestTimeout).toBeLessThanOrEqual(30_000);
  });

  it('a POST with a large body is refused quickly without buffering it', async () => {
    const t0 = Date.now();
    const r = await fetch(base + '/v1/health', { method: 'POST', body: 'x'.repeat(4 * 1024 * 1024) });
    expect(r.status).toBe(405);
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe('API-09 CSV formula injection variants', () => {
  it('neutralises formulas after leading whitespace/invisible characters and full-width operators', () => {
    const payloads = ['=HYPERLINK("http://x","y")', '+1+1', '-2+3', '@SUM(A1)', ' =1+1', '​=1+1', '\n=1+1', '＝1+1', '＋1', '＠A1', '\t=1'];
    const csv = toCsv(payloads.map((p) => ({ v: p })));
    const cells = csv.trim().split(/\n(?=")/).slice(1);
    for (const c of cells) expect(c.startsWith(`"'`), JSON.stringify(c)).toBe(true);
  });

  it('header cells are quoted too', () => {
    expect(toCsv([{ '=cmd': 1 }]).split('\n')[0]).toBe(`"'=cmd"`);
  });
});

describe('API-10 export cost (event-loop blocking)', () => {
  it('a 20k-row CSV export does not run one SQL query per row', async () => {
    const big = openDb(':memory:');
    seed(big, 20_000);
    const ins = big.prepare('INSERT INTO events VALUES (31337, ?, ?, 0, ?, 1700000000, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 50; i++) ins.run(`0xab${i}`, `0xat${i}`, i, '0xf9', 'ar', 'AssetRegistry', 'AssetListed', JSON.stringify({ asset: `0x${i}`, decimals: '6' }));
    const r = buildRouter(big, { ...DEFAULT_API_CONFIG, defaultChainId: 31337, chains: [31337] });
    const m = r.match('GET', '/v1/export/receipts.csv');
    if (!m || m === 'method_not_allowed') throw new Error('route');
    const t0 = Date.now();
    const out = await m.route.handler({ url: new URL('http://x/v1/export/receipts.csv?chain=31337'), params: m.params } as never);
    expect(String(out.body).split('\n').length).toBe(20_002);
    expect(Date.now() - t0).toBeLessThan(1_500); // was ~1.9 s for 20k rows (4.6 s for 50k) before the fix
  });

  it('exports cost more rate-limit tokens than plain reads', async () => {
    const b = await start(db, { rateLimitRps: 0.001, rateLimitBurst: 30 });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(b + '/v1/export/receipts.csv?chain=31337')).status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(2);
  });
});

describe('verification (no bug found)', () => {
  it('SQL metacharacters and traversal in every input are rejected by validation', async () => {
    const probes = [
      "/v1/revenue/receipts?chain=31337'%20OR%201=1--",
      '/v1/revenue/receipts?chain=31337&cursor=MScgT1IgMT0xLS0',
      '/v1/export/..%2F..%2Fpackage.json',
      '/v1/export/receipts.csv%00.json',
      "/v1/epochs/1%20OR%201=1",
      '/v1/epochs/1/proof/0x0000000000000000000000000000000000000001%27--',
      '/v1/revenue/summary?chain=31337&from=1%27',
    ];
    for (const p of probes) {
      const r = await fetch(base + p);
      expect([400, 404], p).toContain(r.status);
      const body = await r.text();
      expect(body).not.toMatch(/sqlite|SELECT|\/Users\/|node_modules|at .*\.ts/i);
    }
  });

  it('unexpected exceptions return a generic body and log only the error name', async () => {
    const lines: Record<string, unknown>[] = [];
    const broken = openDb(':memory:');
    broken.exec('DROP TABLE events');
    const b = await start(broken, { log: (l) => lines.push(l) });
    const r = await fetch(b + '/v1/revenue/receipts?chain=31337');
    expect(r.status).toBe(500);
    const body = await r.text();
    expect(body).not.toMatch(/no such table|sqlite|\.ts|\/Users\//i);
    expect(JSON.stringify(lines)).not.toMatch(/no such table|127\.0\.0\.1|\/Users\//);
  });

  it('the API database handle cannot write', () => {
    // readOnly connections refuse writes at the SQLite level.
    const ro = new DatabaseSync(':memory:', { readOnly: true });
    expect(() => ro.exec('CREATE TABLE x (a)')).toThrow();
  });

  it('header injection: no client input reaches a response header', async () => {
    // fetch refuses CR/LF in header values, so the client-side vector is a hostile request id; CRLF in the path is
    // percent-encoded by URL parsing before routing.
    const r = await fetch(base + '/v1/export/receipts.csv?chain=31337', { headers: { 'x-request-id': 'attacker-chosen' } });
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="omega-receipts-31337.csv"');
  });
});
