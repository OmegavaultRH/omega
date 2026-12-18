/**
 * Red-team round 2 for the relay. Synthetic
 * addresses only, no RPC (fake chain). Each test failed against the code before the fix.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { connect, type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createRelayer } from './relayer.ts';
import { createServer } from './server.ts';
import { createLogger } from './log.ts';
import { memoryStore } from './store.ts';
import type { RelayerChain } from './chain.ts';

const POOL = '0x00000000000000000000000000000000000a0011';
const quiet = createLogger(() => undefined);
let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

function relayer(over: { maxQuotes?: number; feeBps?: () => Promise<number>; now?: () => number } = {}) {
  const chain = (over.feeBps ? { feeBps: over.feeBps } : {}) as RelayerChain;
  return createRelayer(
    {
      poolAllowlist: [POOL],
      processor: '0x00000000000000000000000000000000000c0001',
      feeRecipient: '0x00000000000000000000000000000000000c0002',
      minFee: 0n,
      tokens: [],
      ...(over.feeBps ? { feeConfig: '0x00000000000000000000000000000000000fee01' } : {}),
      ...(over.maxQuotes ? { maxQuotes: over.maxQuotes } : {}),
      ...(over.now ? { now: over.now } : {}),
    },
    chain,
    memoryStore(),
    quiet,
  );
}

async function listen(s: Server) {
  server = s;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

describe('REL-01: unauthenticated quote flood', () => {
  it('flooding /v1/quote never invalidates a quote an honest client already holds', async () => {
    let t = 1_800_000_000_000;
    const r = relayer({ maxQuotes: 100, now: () => t });
    const honest = await r.quote(POOL);
    let refused = 0;
    for (let i = 0; i < 150; i++) {
      t += 1;
      await r.quote(POOL).catch((e: { code?: string }) => {
        expect(e.code).toBe('quote_capacity');
        refused++;
      });
    }
    expect(refused).toBeGreaterThan(0);
    // Before the fix the table was cleared at 10,000 entries and this job failed with quote_unknown. The job is
    // refused later for another reason (the fake chain has no RPC), which proves the quote lookup passed.
    const err = await r
      .submitJob({ chainId: 31337, pool: POOL, withdrawal: { processor: '0x00000000000000000000000000000000000c0001', recipient: POOL, feeRecipient: '0x00000000000000000000000000000000000c0002', relayFee: '0' }, proof: Array.from({ length: 24 }, () => '1'), publicSignals: ['1', '1', '1', '1', '1', '1'], quoteId: honest.quoteId }, { hash: 'x', pools: [POOL], action: 'withdraw', expiresAt: 2e9 }, null, 'r')
      .catch((e: { code: string }) => e.code);
    expect(err).not.toBe('quote_unknown');
    // Once the flood's quotes expire, new quotes are issued again.
    t += 301_000;
    await expect(r.quote(POOL)).resolves.toMatchObject({ pool: expect.any(String) });
  });
});

describe('REL-03: quote requests are not an RPC amplifier', () => {
  it('reads OmegaFeeConfig at most once per 10 s across many quotes', async () => {
    let t = 1_800_000_000_000;
    let reads = 0;
    const r = relayer({ now: () => t, feeBps: async () => (reads++, 10) });
    for (let i = 0; i < 50; i++) expect((await r.quote(POOL)).omegaFee.bps).toBe(10);
    expect(reads).toBe(1);
    t += 10_001;
    await r.quote(POOL);
    expect(reads).toBe(2);
  });
});

describe('REL-02: per-IP limit behind a proxy', () => {
  const get = (port: number, h: Record<string, string>) => fetch(`http://127.0.0.1:${port}/v1/health`, { headers: h }).then((x) => x.status);

  it('with RELAYER_CLIENT_IP_HEADER, two clients behind one proxy have separate buckets and spoofed XFF is ignored', async () => {
    const port = await listen(createServer(relayer(), quiet, { ipRateLimitPerMin: 2, clientIpHeader: 'x-real-ip' }));
    // Attacker drains its own bucket while rotating X-Forwarded-For.
    const a = [];
    for (let i = 0; i < 4; i++) a.push(await get(port, { 'x-real-ip': '198.51.100.1', 'x-forwarded-for': `10.0.0.${i}` }));
    expect(a).toEqual([200, 200, 429, 429]);
    // Before the fix every client shared the proxy's socket address, so the victim was locked out too.
    expect(await get(port, { 'x-real-ip': '198.51.100.2' })).toBe(200);
    // A non-IP header value is never used as the key: it falls back to the socket peer (127.0.0.1, its own bucket).
    expect(await get(port, { 'x-real-ip': 'not-an-ip' })).toBe(200);
  });
});

describe('REL-04: slowloris', () => {
  it('a half-sent request is closed by the headers timeout', async () => {
    const port = await listen(createServer(relayer(), quiet, { headersTimeoutMs: 300, requestTimeoutMs: 600 }));
    const closed = await new Promise<number>((resolve) => {
      const t0 = Date.now();
      const s = connect(port, '127.0.0.1', () => s.write('GET /v1/health HTTP/1.1\r\nHost: x\r\n'));
      s.on('data', () => undefined);
      s.on('close', () => resolve(Date.now() - t0));
      s.on('error', () => undefined);
      setTimeout(() => (s.destroy(), resolve(-1)), 4_000);
    });
    expect(closed).toBeGreaterThan(0);
    expect(closed).toBeLessThan(3_000);
  });
});
