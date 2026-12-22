import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Abi, Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { RevenueSummary, ApiMeta, page, RewardEpoch } from '@omega/sdk';
import {
  openDb,
  runIndexer,
  FakeChain,
  FeeCollector_ABI,
  RevenueRouter_ABI,
  RewardDistributor_ABI,
  BuybackExecutor_ABI,
  BurnVerifier_ABI,
  TeamTreasuryLedger_ABI,
  type Db,
  type SourceConfig,
} from '@omega/indexer';
import { computeEpoch, epochStart, epochEnd, DEFAULT_EPOCH_LENGTH, DEFAULT_EPOCH_ORIGIN } from '@omega/settlement';
import { createApiServer } from './server.ts';
import { openApiDocument } from './openapi.ts';
import { buildRouter, DEFAULT_API_CONFIG } from './server.ts';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const C = { locker: addr(0xaa), fc: addr(0xf1), rr: addr(0xf2), rd: addr(0xf3), be: addr(0xf4), bv: addr(0xf5), tl: addr(0xf6) };
const OMEGA = addr(0xe0);
const USDC = addr(0xd0);
const ALICE = addr(0xa11ce);
const BOB = addr(0xb0b);
const h32 = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const E = 2900n;
const S = epochStart({ epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH }, E);
const END = epochEnd({ epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH }, E);

let db: Db;
let server: Server;
let base: string;
const logLines: string[] = [];

async function get(path: string, init: RequestInit = {}) {
  const r = await fetch(base + path, init);
  const ct = r.headers.get('content-type') ?? '';
  const body = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, headers: r.headers, body: body as any };
}

beforeAll(async () => {
  db = openDb(':memory:');
  const chain = new FakeChain(31337, S - 3600n, 600n);
  const sources: SourceConfig[] = [
    { id: 'hl', chainId: 31337, address: C.locker, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true },
    { id: 'fc', chainId: 31337, address: C.fc, contract: 'FeeCollector', kind: 'economics', startBlock: 1n },
    { id: 'rr', chainId: 31337, address: C.rr, contract: 'RevenueRouter', kind: 'economics', startBlock: 1n },
    { id: 'rd', chainId: 31337, address: C.rd, contract: 'RewardDistributor', kind: 'economics', startBlock: 1n },
    { id: 'be', chainId: 31337, address: C.be, contract: 'BuybackExecutor', kind: 'economics', startBlock: 1n },
    { id: 'bv', chainId: 31337, address: C.bv, contract: 'BurnVerifier', kind: 'economics', startBlock: 1n },
    { id: 'tl', chainId: 31337, address: C.tl, contract: 'TeamTreasuryLedger', kind: 'economics', startBlock: 1n },
  ];
  const A = (x: unknown) => x as Abi;
  chain.mineWithLogs([{ address: C.locker, abi: A(HOODLOCK_ABI), eventName: 'Locked', args: { id: 0n, owner: ALICE, token: OMEGA, amount: 100n, unlockTime: END + 86_400n * 30n } }], S);
  chain.mineWithLogs([{ address: C.locker, abi: A(HOODLOCK_ABI), eventName: 'Locked', args: { id: 1n, owner: BOB, token: OMEGA, amount: 300n, unlockTime: END + 86_400n * 30n } }], S);
  for (let i = 1; i <= 5; i++) {
    chain.mineWithLogs([{ address: C.fc, abi: A(FeeCollector_ABI), eventName: 'FeeReceived', args: { key: h32(i), productId: h32(0x5a9), receiptId: h32(1000 + i), asset: USDC, amount: 1000n, blockNumber: BigInt(i), timestamp: S } }], S + BigInt(i) * 60n);
  }
  chain.mineWithLogs(
    [
      { address: C.fc, abi: A(FeeCollector_ABI), eventName: 'ReceiptSettled', args: { key: h32(1), settlementId: 1n, asset: USDC, amount: 1000n } },
      { address: C.fc, abi: A(FeeCollector_ABI), eventName: 'ReceiptSettled', args: { key: h32(2), settlementId: 1n, asset: USDC, amount: 1000n } },
      { address: C.rr, abi: A(RevenueRouter_ABI), eventName: 'SettlementExecuted', args: { settlementId: 1n, asset: USDC, receiptCount: 2n, amount: 2000n, toBuyback: 800n, toRewards: 1000n, toTeam: 200n, dustCarried: 0n } },
      { address: C.rd, abi: A(RewardDistributor_ABI), eventName: 'EpochFunded', args: { epoch: E, asset: USDC, amount: 1000n, epochTotal: 1000n } },
      { address: C.tl, abi: A(TeamTreasuryLedger_ABI), eventName: 'AllocationReceived', args: { asset: USDC, amount: 200n, totalCredited: 200n } },
    ],
    S + 7200n,
  );
  chain.mineWithLogs([{ address: C.fc, abi: A(FeeCollector_ABI), eventName: 'ReceiptRefunded', args: { key: h32(3), productId: h32(0x5a9), asset: USDC, amount: 1000n, to: addr(0x99) } }], S + 7300n);
  chain.mineWithLogs(
    [
      { address: C.be, abi: A(BuybackExecutor_ABI), eventName: 'BuybackAttempted', args: { attemptId: 1n, assetIn: USDC, adapter: addr(0xad), amountIn: 100n, minOut: 190n } },
      { address: C.be, abi: A(BuybackExecutor_ABI), eventName: 'LockPurchased', args: { purchaseId: 1n, attemptId: 1n, assetIn: USDC, adapter: addr(0xad), amountIn: 100n, lockOut: 200n, quotedOut: 200n } },
      { address: C.bv, abi: A(BurnVerifier_ABI), eventName: 'BurnQueued', args: { purchaseId: 1n, amount: 200n } },
    ],
    S + 7400n,
  );
  chain.mineWithLogs([{ address: C.bv, abi: A(BurnVerifier_ABI), eventName: 'LockBurned', args: { burnId: 1n, purchaseId: 1n, amount: 200n, supplyBefore: 1000n, supplyAfter: 800n } }], S + 7500n);
  chain.mine(1, END + 3600n);
  await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
  const r = computeEpoch(db, { chainId: 31337, locker: C.locker, distributor: C.rd, omegaToken: OMEGA, epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH }, E);
  expect(r.status).toBe('computed');

  server = createApiServer(db, { defaultChainId: 31337, rateLimitRps: 1000, rateLimitBurst: 1000, log: (l) => logLines.push(JSON.stringify(l)) });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('meta', () => {
  it('health + status + SDK-compatible meta', async () => {
    const h = await get('/v1/health');
    expect(h.status).toBe(200);
    expect(h.body.status).toBe('ok');
    expect(h.headers.get('cache-control')).toBe('no-store');
    const s = await get('/v1/status?chain=31337');
    expect(s.body.chains[0].indexedTo).toMatch(/^\d+$/);
    expect(s.body.chains[0].lagBlocks).toBe('0');
    const m = await get('/v1/meta');
    expect(ApiMeta.safeParse(m.body).success).toBe(true);
  });

  it('serves the OpenAPI 3.1 document identical to services/api/openapi.json and documents every route', async () => {
    const r = await get('/v1/openapi.json');
    expect(r.body.openapi).toBe('3.1.0');
    const file = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    expect(file).toEqual(openApiDocument(DEFAULT_API_CONFIG));
    const documented = Object.keys(r.body.paths).map((p: string) => p.replace(/\{(\w+)\}/g, ':$1'));
    for (const route of buildRouter(db, DEFAULT_API_CONFIG).routes) expect(documented).toContain(route.template.replace(':dataset', ':dataset'));
  });
});

describe('revenue', () => {
  it('summary: realized vs pending per asset, by product, never summed across assets; validates against the SDK schema', async () => {
    const r = await get('/v1/revenue/summary?chain=31337&period=all');
    expect(r.status).toBe(200);
    expect(RevenueSummary.safeParse(r.body).success).toBe(true);
    const a = r.body.byAsset[0];
    expect(a.received).toBe('5000');
    expect(a.refunded).toBe('1000');
    expect(a.realized).toBe('2000');
    expect(a.pending).toBe('2000');
    expect(a.allocated).toEqual({ hoodlock: '800', lockers: '1000', team: '200', dust: '0' });
    expect(a.byProduct).toEqual([{ product: h32(0x5a9), amount: '4000' }]);
    expect(r.body.fiat).toBeNull();
  });

  it('accepts the SDK query shape (chainId, from, to) and filters by block time', async () => {
    const all = await get(`/v1/revenue/summary?chainId=31337&from=0&to=${END}`);
    expect(all.status).toBe(200);
    expect(all.body.byAsset[0].received).toBe('5000');
    const none = await get(`/v1/revenue/summary?chainId=31337&from=${new Date(Number(END) * 1000).toISOString()}`);
    expect(none.body.byAsset).toEqual([]);
    expect((await get('/v1/revenue/summary?from=yesterday')).status).toBe(400);
  });

  it('summary for a chain with no Omega deployment returns empty arrays, not sample data', async () => {
    const r = await get('/v1/revenue/summary?chain=4663');
    expect(r.body.byAsset).toEqual([]);
    expect(r.body.provenance.indexed).toBe(false);
  });

  it('receipts paginate with an opaque cursor and carry status', async () => {
    const p1 = await get('/v1/revenue/receipts?chain=31337&limit=2');
    expect(p1.body.items.length).toBe(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await get(`/v1/revenue/receipts?chain=31337&limit=2&cursor=${p1.body.nextCursor}`);
    const p3 = await get(`/v1/revenue/receipts?chain=31337&limit=2&cursor=${p2.body.nextCursor}`);
    expect(p3.body.nextCursor).toBeNull();
    const all = [...p1.body.items, ...p2.body.items, ...p3.body.items];
    expect(new Set(all.map((x: any) => x.receiptKey)).size).toBe(5);
    expect(Object.fromEntries(all.map((x: any) => [x.receiptKey, x.status]))).toMatchObject({ [h32(1)]: 'settled', [h32(3)]: 'refunded', [h32(5)]: 'received' });
  });

  it('allocations show the 40/50/10 settlement', async () => {
    const r = await get('/v1/allocations?chain=31337');
    expect(r.body.items[0]).toMatchObject({ amount: '2000', toBuyback: '800', toRewards: '1000', toTeam: '200', bps: { buyback: 4000, rewards: 5000, team: 1000 } });
  });
});

describe('buyback, burns, team', () => {
  it('purchases and burns are separate records', async () => {
    const b = await get('/v1/buybacks?chain=31337');
    expect(b.body.items.map((x: any) => x.type)).toEqual(['LockPurchased', 'BuybackAttempted']);
    const u = await get('/v1/burns?chain=31337');
    expect(u.body.items.map((x: any) => x.kind)).toEqual(['supply_reducing_burn', 'queued']);
  });

  it('team ledger', async () => {
    const t = await get('/v1/team-ledger?chain=31337');
    expect(t.body.items[0]).toMatchObject({ type: 'AllocationReceived', amount: '200' });
  });
});

describe('epochs', () => {
  it('lists epochs with computed root and funding', async () => {
    const r = await get('/v1/epochs?chain=31337');
    const e = r.body.items.find((x: any) => x.epoch === Number(E));
    expect(e.status).toBe('computed');
    expect(e.perAsset[0]).toMatchObject({ funding: '1000', claimed: '0' });
    expect(r.body.methodology.trust).toMatch(/not trustless/);
    const sdk = await get('/v1/rewards/epochs?chain=31337');
    expect(page(RewardEpoch).safeParse(sdk.body).success).toBe(true);
  });

  it('epoch detail: summary and full reproducible bundle', async () => {
    const s = await get(`/v1/epochs/${E}?chain=31337`);
    expect(s.body.root).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s.body.leafCount).toBe(2);
    const f = await get(`/v1/epochs/${E}?chain=31337&include=full`);
    expect(f.body.snapshot.leaves.length).toBe(2);
    expect((await get('/v1/epochs/12345?chain=31337')).status).toBe(404);
  });

  it('proof is returned only for the requested address, is not cacheable, and the address is not logged', async () => {
    logLines.length = 0;
    const r = await get(`/v1/epochs/${E}/proof/${BOB}?chain=31337`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body.claims).toEqual([expect.objectContaining({ amount: '750', asset: USDC })]);
    const none = await get(`/v1/epochs/${E}/proof/${addr(0x1234)}?chain=31337`);
    expect(none.body.claims).toEqual([]);
    const joined = logLines.join('\n');
    expect(joined).not.toContain(BOB.slice(2));
    expect(joined).not.toContain('1234');
    expect(joined).toContain('/v1/epochs/:id/proof/:address');
  });
});

describe('registry + hoodlock', () => {
  it('Omega contracts: deployed on 4663 from the deployments file, "not deployed" on the testnet; HoodLock is external', async () => {
    const r = await get('/v1/contracts');
    const live = r.body.items.filter((x: any) => x.chainId === 4663 && x.owner === 'Omega');
    expect(live.length).toBe(51); // agent wallet factory v1 + v2 + 1 rewards key + 19 core + 3 swap router add-on keys + 17 privacy add-on keys + 2 second vault factory keys + 4 Relay fee keys + 3 buyback keys
    expect(live.every((x: any) => x.status === 'deployed' && /^0x[0-9a-f]{40}$/.test(x.address))).toBe(true);
    const testnet = r.body.items.filter((x: any) => x.chainId === 46630 && x.owner === 'Omega');
    expect(testnet.length).toBeGreaterThan(0);
    expect(testnet.every((x: any) => x.status === 'not deployed' && x.address === null)).toBe(true);
    expect(r.body.items.find((x: any) => x.name === 'HoodLock RobinhoodLocker').status).toMatch(/external/);
  });

  it('hoodlock stats from indexed events', async () => {
    const r = await get('/v1/hoodlock/stats?chain=31337');
    expect(r.body.indexed).toBe(true);
    expect(r.body.totals).toMatchObject({ locksCreated: 2, notWithdrawn: 2, stillLockedAtIndexedHead: 2, distinctTokens: 1 });
    const none = await get('/v1/hoodlock/stats?chain=46630');
    expect(none.body.indexed).toBe(false);
  });
});

describe('exports', () => {
  it('CSV and JSON', async () => {
    const c = await get('/v1/export/receipts.csv?chain=31337');
    expect(c.headers.get('content-type')).toMatch(/text\/csv/);
    expect(c.body.split('\n')[0]).toContain('receiptKey');
    expect(c.body.trim().split('\n').length).toBe(6);
    const j = await get('/v1/export/hoodlock-events.json?chain=31337');
    expect(j.body.items.length).toBe(2);
    expect((await get('/v1/export/secrets.csv')).status).toBe(404);
  });
});

describe('errors, validation, CORS, rate limit', () => {
  it('uniform error schema with request id', async () => {
    for (const [path, status] of [
      ['/v1/revenue/summary?chain=1', 400],
      ['/v1/revenue/receipts?limit=0', 400],
      ['/v1/revenue/receipts?limit=abc', 400],
      ['/v1/revenue/receipts?cursor=%2F%2F', 400],
      ['/v1/revenue/summary?period=1y', 400],
      ['/v1/revenue/summary?unknown=1', 400],
      ['/v1/revenue/summary?chain=31337&chain=4663', 400],
      [`/v1/epochs/${E}/proof/0xnotanaddress?chain=31337`, 400],
      ['/v1/nope', 404],
    ] as const) {
      const r = await get(path);
      expect(r.status, path).toBe(status);
      expect(r.body.error.code).toBeTypeOf('string');
      expect(r.body.error.requestId).toBe(r.headers.get('x-request-id'));
    }
    const post = await get('/v1/health', { method: 'POST' });
    expect(post.status).toBe(405);
  });

  it('CORS for public GET data and preflight', async () => {
    const r = await get('/v1/health', { headers: { origin: 'https://example.org' } });
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    const p = await fetch(base + '/v1/health', { method: 'OPTIONS' });
    expect(p.status).toBe(204);
    expect(p.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
  });

  it('cache headers carry freshness', async () => {
    const r = await get('/v1/revenue/summary?chain=31337');
    expect(r.headers.get('cache-control')).toMatch(/public, max-age=15/);
    expect(r.headers.get('x-data-freshness')).toMatch(/indexedTo=\d+/);
  });

  it('token bucket per IP returns 429 with Retry-After', async () => {
    const s2 = createApiServer(db, { defaultChainId: 31337, rateLimitRps: 1, rateLimitBurst: 3, log: () => {} });
    await new Promise<void>((res) => s2.listen(0, '127.0.0.1', res));
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(b2 + '/v1/health')).status);
    const last = await fetch(b2 + '/v1/health');
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    expect(codes).toContain(429);
    expect(last.headers.get('retry-after')).toMatch(/^\d+$/);
    await new Promise<void>((r) => s2.close(() => r()));
  });

  it('access log never contains query strings', async () => {
    logLines.length = 0;
    await get('/v1/revenue/summary?chain=31337&period=7d');
    expect(logLines.join('')).not.toContain('period');
  });
});
