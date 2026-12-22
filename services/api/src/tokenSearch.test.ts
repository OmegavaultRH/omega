/**
 * /v1/tokens/search: ranking, sanitisation, address queries, HTTP contract, and the background directory builder
 * (adaptive log scan, Multicall3 metadata, incremental refresh) against a fake JSON-RPC. No network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, stringToHex, type Hex } from 'viem';
import { openDb } from '@omega/indexer';
import { createApiServer } from './server.ts';
import { TokenDirectory, TokenSearchService, TOPIC_TOKEN_LAUNCHED_V2, TOPIC_TOKEN_LAUNCHED_V3, MULTICALL3, cleanTokenText, hoodlockLockedTokens, type JsonRpc, type LaunchSource } from './tokenSearch.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

describe('TokenDirectory.search ranking', () => {
  const dir = new TokenDirectory({ chainId: 4663, rpc: async () => null });
  dir.seed([
    { address: A(1), symbol: 'LOCKER', name: 'Some token', decimals: 18, sources: ['pons-v2'], rank: 50 },
    { address: A(2), symbol: 'LOCK', name: 'Lock older', decimals: 18, sources: ['pons-v2'], rank: 10 },
    { address: A(3), symbol: 'LOCK', name: 'Lock newer', decimals: 18, sources: ['pons-v3'], rank: 90 },
    { address: A(4), symbol: 'XYZ', name: 'lock', decimals: 6, sources: ['hoodlock'], rank: 80 },
    { address: A(5), symbol: 'ABC', name: 'Lockdown', decimals: 18, sources: ['pons-v2'], rank: 70 },
    { address: A(6), symbol: 'HODL', name: 'Unlocked forever', decimals: 18, sources: ['pons-v2'], rank: 60 },
    { address: A(7), symbol: 'BLOCKS', name: 'Nothing', decimals: 18, sources: ['pons-v2'], rank: 100 },
    { address: A(8), symbol: 'PEPE', name: 'Pepe', decimals: 18, sources: ['pons-v2', 'hoodlock'], rank: 5 },
  ]);

  it('exact symbol, symbol prefix, exact name, name prefix, substring; ties newest first; case-insensitive', () => {
    const r = dir.search('LoCk', 20);
    expect(r.items.map((i) => i.address)).toEqual([A(3), A(2), A(1), A(4), A(5), A(7), A(6)]);
    expect(r.items[0]).toEqual({ address: A(3), symbol: 'LOCK', name: 'Lock newer', decimals: 18, sources: ['pons-v3'] });
    expect(r.index).toEqual({ tokens: 8, ready: false, toBlock: null });
  });

  it('limit cuts across tiers; no match → empty', () => {
    expect(dir.search('lock', 3).items.map((i) => i.address)).toEqual([A(3), A(2), A(1)]);
    expect(dir.search('zzz', 20).items).toEqual([]);
  });

  it('a full address returns that token (any case), or nothing', () => {
    expect(dir.search(A(8).toUpperCase().replace('0X', '0x'), 20).items).toEqual([{ address: A(8), symbol: 'PEPE', name: 'Pepe', decimals: 18, sources: ['hoodlock', 'pons-v2'] }]);
    expect(dir.search(A(99), 20).items).toEqual([]);
  });

  it('sanitises untrusted text: control, zero-width and bidi characters stripped, lengths capped', () => {
    expect(cleanTokenText('US​D‮C\u0000', 32)).toBe('USDC');
    expect(cleanTokenText('  a \n\t b  ', 32)).toBe('a b');
    expect([...cleanTokenText('x'.repeat(500), 100)].length).toBe(100);
    expect(cleanTokenText('​‍', 32)).toBe('');
    const d = new TokenDirectory({ chainId: 4663, rpc: async () => null });
    d.seed([
      { address: A(1), symbol: 'S⁦Y⁩M' + 'Q'.repeat(40), name: 'N'.repeat(300), decimals: 18, sources: ['pons-v2'] },
      { address: A(2), symbol: '​', name: 'hidden only', decimals: 18, sources: ['pons-v2'] },
    ]);
    const [it] = d.search('sym', 5).items;
    expect(it!.symbol).toBe('SYM' + 'Q'.repeat(29));
    expect(it!.name.length).toBe(100);
    expect(d.search('hidden', 5).items).toEqual([]);
    // Hidden characters in the query do not defeat the match.
    expect(d.search('S​YM', 5).items).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Fake chain
// ---------------------------------------------------------------------------------------------------------------

const MC = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const SEL = { symbol: '0x95d89b41', name: '0x06fdde03', decimals: '0x313ce567' } as const;
type Tok = { symbol?: string | Hex; name?: string; decimals?: number; noCode?: boolean; bytes32?: boolean };

class FakeRpc {
  head = 1_000n;
  /** factory → logs (token, block, logIndex) */
  logs = new Map<string, { token: string; block: bigint; logIndex: number; topic0: string }[]>();
  tokens = new Map<string, Tok>();
  maxLogs = 5;
  maxSpan = 400n;
  calls: { method: string; from?: bigint; to?: bigint; n?: number }[] = [];
  fail429 = 0;
  rpc: JsonRpc = async (method, params) => {
    if (this.fail429 > 0) {
      this.fail429--;
      throw Object.assign(new Error('HTTP 429'), { status: 429 });
    }
    if (method === 'eth_blockNumber') {
      this.calls.push({ method });
      return `0x${this.head.toString(16)}`;
    }
    if (method === 'eth_getLogs') {
      const f = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string };
      const from = BigInt(f.fromBlock);
      const to = BigInt(f.toBlock);
      if (to - from + 1n > this.maxSpan) throw Object.assign(new Error(`query spans ${to - from + 1n} blocks, but only ${this.maxSpan} are allowed for this request`), { rpcCode: -32602 });
      this.calls.push({ method, from, to });
      const out = (this.logs.get(f.address) ?? []).filter((l) => l.topic0 === f.topics[0] && l.block >= from && l.block <= to && l.block <= this.head);
      if (out.length > this.maxLogs) throw Object.assign(new Error(`logs matched by query exceeds limit of ${this.maxLogs}`), { rpcCode: -32000 });
      return out.map((l) => ({ topics: [l.topic0, `0x${l.token.slice(2).padStart(64, '0')}`, `0x${'0'.repeat(64)}`], blockNumber: `0x${l.block.toString(16)}`, logIndex: `0x${l.logIndex.toString(16)}`, data: '0x' }));
    }
    if (method === 'eth_call') {
      const c = params[0] as { to: string; data: Hex };
      expect(c.to).toBe(MULTICALL3);
      const { args } = decodeFunctionData({ abi: MC, data: c.data });
      const calls = args[0] as readonly { target: string; callData: Hex }[];
      this.calls.push({ method, n: calls.length });
      const res = calls.map(({ target, callData }) => {
        const t = this.tokens.get(target.toLowerCase());
        if (!t || t.noCode) return { success: true, returnData: '0x' as Hex };
        if (callData === SEL.symbol) {
          if (t.symbol === undefined) return { success: false, returnData: '0x' as Hex };
          return { success: true, returnData: t.bytes32 ? stringToHex(t.symbol, { size: 32 }) : encodeAbiParameters([{ type: 'string' }], [t.symbol]) };
        }
        if (callData === SEL.name) return t.name === undefined ? { success: false, returnData: '0x' as Hex } : { success: true, returnData: encodeAbiParameters([{ type: 'string' }], [t.name]) };
        if (callData === SEL.decimals) return t.decimals === undefined ? { success: false, returnData: '0x' as Hex } : { success: true, returnData: encodeAbiParameters([{ type: 'uint8' }], [t.decimals]) };
        return { success: false, returnData: '0x' as Hex };
      });
      return encodeFunctionResult({ abi: MC, functionName: 'aggregate3', result: res });
    }
    throw new Error(`unexpected ${method}`);
  };
  launch(factory: string, topic0: string, token: string, block: bigint, logIndex = 0, meta: Tok = {}) {
    const l = this.logs.get(factory) ?? [];
    l.push({ token, block, logIndex, topic0 });
    this.logs.set(factory, l);
    this.tokens.set(token, meta);
  }
}

const F3 = A(0xf3);
const F2 = A(0xf2);
const SOURCES: LaunchSource[] = [
  { id: 'pons-v3', factory: F3, topic0: TOPIC_TOKEN_LAUNCHED_V3, startBlock: 100n },
  { id: 'pons-v2', factory: F2, topic0: TOPIC_TOKEN_LAUNCHED_V2, startBlock: 0n },
];

describe('TokenDirectory builder (fake RPC)', () => {
  it('scans launch logs adaptively, reads metadata via Multicall3, skips unreadable tokens, refreshes incrementally', async () => {
    const rpc = new FakeRpc();
    // 12 v2 launches packed into blocks 200..211 (more than maxLogs per query → the scan must split).
    for (let i = 0; i < 12; i++) rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x100 + i), 200n + BigInt(i), 0, { symbol: `T${i}`, name: `Token ${i}`, decimals: 18 });
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x200), 500n, 3, { symbol: 'LOCK', name: 'Lock v3', decimals: 18 });
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x201), 501n, 0, { noCode: true });
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x202), 502n, 0, { symbol: undefined, name: 'No symbol', decimals: 18 });
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x203), 503n, 0, { symbol: 'B32', bytes32: true, name: 'Bytes32 symbol', decimals: 8 });
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x204), 504n, 0, { symbol: 'NODEC', name: 'No decimals' });
    rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x300), 2_000n, 0, { symbol: 'LATE', name: 'Later', decimals: 18 }); // beyond head for now
    rpc.tokens.set(A(0x400), { symbol: 'V1LOCK', name: 'A v1 token', decimals: 18 });
    let locked = [{ token: A(0x400), block: 700 }, { token: A(0x200), block: 900 }];
    const lockedCalls: number[] = [];
    rpc.fail429 = 2; // first requests are rate-limited, then succeed after backoff

    const dir = new TokenDirectory({
      chainId: 4663,
      rpc: rpc.rpc,
      launchSources: SOURCES,
      lockedTokens: (after) => (lockedCalls.push(after), locked.filter((l) => l.block > after)),
      maxLogSpan: 10_000n,
      batchSize: 4,
      concurrency: 2,
      backoffMs: 1,
      confirmations: 10n,
    });
    expect(dir.search('t', 50).index.ready).toBe(false);
    await dir.refresh();

    const s = dir.stats;
    expect(s.ready).toBe(true);
    expect(s.toBlock).toBe('990');
    expect(s.logSpan).toBe('400'); // learned from the node's "only N are allowed" answer
    expect(s.tokens).toBe(12 + 3); // 12 v2 + LOCK + B32 + V1LOCK; no-code, no-symbol and no-decimals left out
    expect(s.rejected).toBe(3);
    expect(s.pending).toBe(0);
    // Every accepted eth_getLogs stayed within the node limits, and the v3 scan began at its start block.
    const gl = rpc.calls.filter((c) => c.method === 'eth_getLogs');
    expect(gl.every((c) => c.to! - c.from! + 1n <= 400n)).toBe(true);
    expect(gl.some((c) => c.from === 100n)).toBe(true);
    expect(rpc.calls.filter((c) => c.method === 'eth_call').every((c) => c.n! <= 12)).toBe(true);

    const lock = dir.search('lock', 10);
    expect(lock.items.map((i) => i.symbol)).toEqual(['LOCK', 'V1LOCK']);
    expect(lock.items[0]).toEqual({ address: A(0x200), symbol: 'LOCK', name: 'Lock v3', decimals: 18, sources: ['hoodlock', 'pons-v3'] });
    expect(lock.items[1]!.sources).toEqual(['hoodlock']);
    expect(dir.search(A(0x203), 5).items[0]).toMatchObject({ symbol: 'B32', decimals: 8 });
    // Newest launch first among equals: T11 (block 211) before T0 (block 200).
    expect(dir.search('token', 3).items.map((i) => i.symbol)).toEqual(['T11', 'T10', 'T9']);

    // Incremental: the next pass scans only new blocks and reads only new tokens.
    rpc.head = 2_100n;
    rpc.launch(F3, TOPIC_TOKEN_LAUNCHED_V3, A(0x205), 1_500n, 0, { symbol: 'NEW', name: 'New one', decimals: 18 });
    locked = [...locked, { token: A(0x100), block: 1_200 }];
    rpc.calls = [];
    await dir.refresh();
    const gl2 = rpc.calls.filter((c) => c.method === 'eth_getLogs');
    expect(Math.min(...gl2.map((c) => Number(c.from)))).toBe(991);
    const mc2 = rpc.calls.filter((c) => c.method === 'eth_call');
    expect(mc2.reduce((n, c) => n + c.n!, 0)).toBe(2 * 3); // NEW + LATE only
    expect(lockedCalls).toEqual([-1, 900]);
    expect(dir.stats).toMatchObject({ tokens: 17, toBlock: '2090' });
    expect(dir.search('t0', 5).items[0]!.sources).toEqual(['hoodlock', 'pons-v2']);
    expect(dir.search('new', 5).items[0]!.address).toBe(A(0x205));
  });

  it('caps the number of tokens', async () => {
    const rpc = new FakeRpc();
    for (let i = 0; i < 10; i++) rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x500 + i), 10n + BigInt(i), 0, { symbol: `C${i}`, name: 'Capped', decimals: 18 });
    const dir = new TokenDirectory({ chainId: 4663, rpc: rpc.rpc, launchSources: SOURCES, maxEntries: 4, backoffMs: 1, confirmations: 0n });
    await dir.refresh();
    expect(dir.size).toBe(4);
    // Newest launches are read first, so they are the ones kept.
    expect(dir.search('capped', 10).items.map((i) => i.symbol)).toEqual(['C9', 'C8', 'C7', 'C6']);
  });

  it('a full directory still takes later launches, dropping its oldest tokens', async () => {
    const rpc = new FakeRpc();
    for (let i = 0; i < 6; i++) rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x700 + i), 10n + BigInt(i), 0, { symbol: `F${i}`, name: 'Full', decimals: 18 });
    const dir = new TokenDirectory({ chainId: 4663, rpc: rpc.rpc, launchSources: SOURCES, maxEntries: 4, backoffMs: 1, confirmations: 0n });
    await dir.refresh();
    expect(dir.search('full', 10).items.map((i) => i.symbol)).toEqual(['F5', 'F4', 'F3', 'F2']);
    // Two launches after the directory filled up: they must be searchable (the oldest two make room).
    rpc.head = 2_000n;
    rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x710), 1_500n, 0, { symbol: 'NEWA', name: 'Full', decimals: 18 });
    rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x711), 1_501n, 0, { symbol: 'NEWB', name: 'Full', decimals: 18 });
    await dir.refresh();
    expect(dir.size).toBe(4);
    expect(dir.search('full', 10).items.map((i) => i.symbol)).toEqual(['NEWB', 'NEWA', 'F5', 'F4']);
  });

  it('a failed pass keeps its progress and the next pass resumes', async () => {
    const rpc = new FakeRpc();
    rpc.launch(F2, TOPIC_TOKEN_LAUNCHED_V2, A(0x600), 50n, 0, { symbol: 'R', name: 'Resume', decimals: 18 });
    const dir = new TokenDirectory({ chainId: 4663, rpc: rpc.rpc, launchSources: SOURCES, retries: 2, backoffMs: 1, confirmations: 0n });
    rpc.fail429 = 3;
    await expect(dir.refresh()).rejects.toThrow('429');
    expect(dir.stats.ready).toBe(false);
    await dir.refresh();
    expect(dir.stats.ready).toBe(true);
    expect(dir.search('resume', 5).items).toHaveLength(1);
  });
});

describe('hoodlockLockedTokens (indexer DB)', () => {
  it('distinct lower-cased tokens of Locked events after a block, with their latest lock block', () => {
    const db = openDb(':memory:');
    const ins = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const ev = (block: number, name: string, args: Record<string, string>, chain = 4663) => ins.run(chain, `0xb${block}`, `0xt${block}${name}`, 0, block, 1_700_000_000 + block, A(0xaa), 'hl', 'RobinhoodLocker', name, JSON.stringify(args));
    const T1 = '0x00000000000000000000000000000000000000AB';
    ev(10, 'Locked', { id: '1', token: T1 });
    ev(20, 'Locked', { id: '2', token: T1.toLowerCase() });
    ev(15, 'Locked', { id: '3', token: A(0xcd) });
    ev(30, 'Withdrawn', { id: '3', token: A(0xef) });
    ev(40, 'Locked', { id: '4', token: A(0x99) }, 31337);
    ev(50, 'Locked', { id: '5', token: 'not-an-address' });
    const all = hoodlockLockedTokens(db, 4663, -1).sort((a, b) => a.block - b.block);
    expect(all).toEqual([{ token: A(0xcd), block: 15 }, { token: T1.toLowerCase(), block: 20 }]);
    expect(hoodlockLockedTokens(db, 4663, 15)).toEqual([{ token: T1.toLowerCase(), block: 20 }]);
  });
});

describe('GET /v1/tokens/search', () => {
  let api: Server;
  let base: string;
  const dir = new TokenDirectory({ chainId: 4663, rpc: async () => null });
  dir.seed([
    { address: A(1), symbol: 'LOCK', name: 'Lock', decimals: 18, sources: ['pons-v3'], rank: 2 },
    { address: A(2), symbol: 'LOCKY', name: 'Locky', decimals: 9, sources: ['hoodlock', 'pons-v2'], rank: 1 },
    ...Array.from({ length: 60 }, (_, i) => ({ address: A(0x1000 + i), symbol: `MANY${i}`, name: 'Many', decimals: 18, sources: ['pons-v2'], rank: i })),
  ]);
  beforeAll(async () => {
    api = createApiServer(openDb(':memory:'), { tokenSearch: new TokenSearchService([dir]), log: () => {}, rateLimitBurst: 1000, rateLimitRps: 1000 });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });
  afterAll(() => api.close());
  const get = async (p: string) => {
    const r = await fetch(base + p);
    return { status: r.status, headers: r.headers, body: (await r.json()) as any };
  };

  it('200 with the documented shape and a short public cache', async () => {
    const r = await get('/v1/tokens/search?chain=4663&q=lock');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=30, stale-while-revalidate=60');
    expect(r.body).toEqual({
      chainId: 4663,
      query: 'lock',
      items: [
        { address: A(1), symbol: 'LOCK', name: 'Lock', decimals: 18, sources: ['pons-v3'] },
        { address: A(2), symbol: 'LOCKY', name: 'Locky', decimals: 9, sources: ['hoodlock', 'pons-v2'] },
      ],
      index: { tokens: 62, ready: false, toBlock: null },
    });
    // chain defaults to 4663; chainId alias works; address query.
    expect((await get('/v1/tokens/search?q=LOCKY')).body.items[0].address).toBe(A(2));
    expect((await get('/v1/tokens/search?chainId=4663&q=lock')).body.items).toHaveLength(2);
    expect((await get(`/v1/tokens/search?q=${A(2)}`)).body.items).toHaveLength(1);
  });

  it('limit: default 20, max 50, 1..50 enforced; q 1..64 enforced', async () => {
    expect((await get('/v1/tokens/search?q=many')).body.items).toHaveLength(20);
    expect((await get('/v1/tokens/search?q=many&limit=50')).body.items).toHaveLength(50);
    expect((await get('/v1/tokens/search?q=many&limit=1')).body.items).toHaveLength(1);
    for (const bad of ['limit=0', 'limit=51', 'limit=-1', 'limit=abc', 'limit=1e1']) expect((await get(`/v1/tokens/search?q=many&${bad}`)).status).toBe(400);
    expect((await get('/v1/tokens/search')).status).toBe(400);
    expect((await get('/v1/tokens/search?q=')).status).toBe(400);
    expect((await get('/v1/tokens/search?q=%20%20')).status).toBe(400);
    expect((await get(`/v1/tokens/search?q=${'a'.repeat(65)}`)).status).toBe(400);
    expect((await get(`/v1/tokens/search?q=${'a'.repeat(64)}`)).status).toBe(200);
    expect((await get('/v1/tokens/search?q=a&extra=1')).status).toBe(400);
  });

  it('404 not_found on a chain without a directory, and when the service is not configured', async () => {
    const r = await get('/v1/tokens/search?chain=31337&q=lock');
    expect(r.status).toBe(404);
    expect(r.body.error).toMatchObject({ code: 'not_found', details: { reason: 'unsupported_chain' } });
    expect((await get('/v1/tokens/search?chain=999&q=lock')).status).toBe(404);
    const off = createApiServer(openDb(':memory:'), { log: () => {} });
    await new Promise<void>((res) => off.listen(0, '127.0.0.1', res));
    const x = await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/v1/tokens/search?chain=4663&q=lock`);
    expect(x.status).toBe(404);
    expect(((await x.json()) as any).error.code).toBe('not_found');
    off.close();
  });
});
