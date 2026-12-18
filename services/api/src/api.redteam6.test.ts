/**
 * Red team round 6 (2026-12-17): token search CPU (RT6-API-01), cold start (RT6-API-02), ipfs path traversal in the
 * logo proxy (RT6-API-03). Synthetic tokens only; no network.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb } from '@omega/indexer';
import { createApiServer } from './server.ts';
import { resolveLogoUrl } from './tokenLogo.ts';
import { cleanTokenText, SNAPSHOT_VERSION, TokenDirectory, TokenSearchService, type LaunchSource, type TokenSearchItem } from './tokenSearch.ts';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const WORDS = ['moon', 'pepe', 'doge', 'hood', 'omega', 'cat', 'frog', 'rocket', 'based', 'chad', 'wojak', 'gm', 'ünï', 'Ἀθ'];
const noRpc = async () => {
  throw new Error('no rpc in this test');
};

/** The ranking as first shipped (full scan): the reference the indexed search must match exactly. */
function reference(items: { address: string; symbol: string; name: string; rank: number }[]) {
  const sorted = items
    .map((e) => ({ ...e, s: cleanTokenText(e.symbol, 32).toLowerCase(), n: cleanTokenText(e.name, 100).toLowerCase() }))
    .sort((a, b) => b.rank - a.rank || (a.address < b.address ? -1 : 1));
  return (query: string, limit: number): string[] => {
    const q = cleanTokenText(query, 64).toLowerCase();
    if (!q) return [];
    const tier = (e: (typeof sorted)[number]) => (e.s === q ? 0 : e.s.startsWith(q) ? 1 : e.n === q ? 2 : e.n.startsWith(q) ? 3 : e.s.includes(q) || e.n.includes(q) ? 4 : -1);
    const b: string[][] = [[], [], [], [], []];
    for (const e of sorted) {
      const t = tier(e);
      if (t >= 0 && b[t]!.length < limit) b[t]!.push(e.address);
    }
    return b.flat().slice(0, limit);
  };
}

function synthetic(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const w = WORDS[i % WORDS.length]!;
    // Some exact-name / exact-symbol collisions, an empty name, and symbols equal to other tokens' names.
    const symbol = i % 97 === 0 ? w.toUpperCase() : i % 89 === 0 ? `${w} token number ${i - 1}` : `${w.toUpperCase()}${i}`;
    const name = i % 101 === 0 ? '' : i % 53 === 0 ? w : `${w} token number ${i}`;
    return { address: A(0x10000 + i), symbol, name, decimals: 18, sources: ['pons-v3'], rank: (i * 7919) % n };
  });
}

describe('RT6-API-01 token search cost', () => {
  const items = synthetic(6_000);
  const ref = reference(items);
  const dir = new TokenDirectory({ chainId: 4663, rpc: noRpc });
  dir.seed(items);

  it('returns exactly what the full-scan ranking returned, for many query shapes and limits', () => {
    const queries = ['pepe', 'PEPE', 'pepe1', 'pepe12', 'e', 'o', 'token', 'token number 1', 'number 99', 'doge token number 1999', 'moon', 'gm', 'g', '1', '12', '999', 'ünï', 'ἀθ', 'cat token', 'zzzz', 'x', 'r', 'rocket token number 4', 'hood', 'chad1', '9'];
    for (const q of queries) {
      for (const limit of [1, 5, 20, 50]) {
        expect(dir.search(q, limit).items.map((i: TokenSearchItem) => i.address), `${q} @${limit}`).toEqual(ref(q, limit));
      }
    }
  }, 120_000);

  it('a query that matches nothing looks at no entry; a popular one stops as soon as the answer is fixed', () => {
    const miss = { examined: 0 };
    expect(dir.search('zq7x9k2m', 20, miss).items).toEqual([]);
    expect(miss.examined).toBe(0); // was: every entry, for every distinct miss
    const hot = { examined: 0 };
    expect(dir.search('pepe', 20, hot).items).toHaveLength(20);
    expect(hot.examined).toBeLessThan(200);
    const sub = { examined: 0 };
    expect(dir.search('token', 20, sub).items).toHaveLength(20);
    expect(sub.examined).toBeLessThan(200);
  });

  describe('route', () => {
    let api: Server;
    let base: string;
    let searches = 0;
    const counted = new TokenDirectory({ chainId: 4663, rpc: noRpc });
    counted.seed(items);
    const realSearch = counted.search.bind(counted);
    counted.search = (q, l, p) => (searches++, realSearch(q, l, p));
    beforeAll(async () => {
      api = createApiServer(openDb(':memory:'), { tokenSearch: new TokenSearchService([counted]), log: () => {}, rateLimitBurst: 10_000, rateLimitRps: 10_000, searchBudgetMsPerSec: 1_000 });
      await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    });
    afterAll(() => api.close());

    it('limit and invisible-character variants of one query share one memo entry', async () => {
      const before = searches;
      const bodies = [];
      for (const p of ['q=pepe&limit=5', 'q=PEPE', 'q=pe%E2%80%8Bpe&limit=50', 'q=%20pepe%20&limit=1']) {
        const r = await fetch(`${base}/v1/tokens/search?${p}`);
        expect(r.status).toBe(200);
        bodies.push((await r.json()) as { items: TokenSearchItem[]; query: string });
      }
      expect(searches - before).toBe(1);
      expect(bodies[0]!.items).toHaveLength(5);
      expect(bodies[1]!.items).toHaveLength(20);
      expect(bodies[2]!.items).toHaveLength(50);
      expect(bodies[3]!.items).toHaveLength(1);
      expect(bodies[1]!.items.slice(0, 5)).toEqual(bodies[0]!.items);
      expect(bodies[1]!.query).toBe('PEPE'); // the echo is still the caller's own query
    });

    it('uncached searches draw on a global time budget: past it → 503 busy + Retry-After; memo hits still answer', async () => {
      const tight = createApiServer(openDb(':memory:'), { tokenSearch: new TokenSearchService([dir]), log: () => {}, rateLimitBurst: 10_000, rateLimitRps: 10_000, searchBudgetMsPerSec: 0.0001 });
      await new Promise<void>((r) => tight.listen(0, '127.0.0.1', r));
      const b = `http://127.0.0.1:${(tight.address() as AddressInfo).port}/v1/tokens/search`;
      expect((await fetch(`${b}?q=moon`)).status).toBe(200);
      const busy = await fetch(`${b}?q=zz${Math.random().toString(36).slice(2)}`);
      expect(busy.status).toBe(503);
      expect(busy.headers.get('retry-after')).toBe('1');
      expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('busy');
      expect((await fetch(`${b}?q=MOON`)).status).toBe(200); // memo hit
      tight.close();
    });
  });
});

describe('RT6-API-02 cold start: the directory is saved and restored', () => {
  const dirPath = mkdtempSync(join(tmpdir(), 'omega-rt6-'));
  const SRC: LaunchSource[] = [{ id: 'pons-v3', factory: A(0xf3), topic0: `0x${'33'.repeat(32)}`, startBlock: 100n }];

  it('round trip: a restored directory answers at once (ready) and the next pass resumes where the saved one stopped', async () => {
    const path = join(dirPath, 'ok.json');
    const a = new TokenDirectory({ chainId: 4663, rpc: noRpc, launchSources: SRC });
    a.seed([
      { address: A(1), symbol: 'LOCK', name: 'Lock', decimals: 18, sources: ['pons-v3'], rank: 5 },
      { address: A(2), symbol: 'LOCKY', name: 'Locky', decimals: 6, sources: ['hoodlock', 'pons-v3'], rank: 9 },
    ]);
    await a.save(path);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    saved.nextBlock = { 'pons-v3': '5000' };
    saved.scannedTo = '4999';
    writeFileSync(path, JSON.stringify(saved));

    const calls: { method: string; params: unknown[] }[] = [];
    const b = new TokenDirectory({
      chainId: 4663,
      launchSources: SRC,
      snapshotPath: path,
      confirmations: 0n,
      rpc: async (method, params) => (calls.push({ method, params }), method === 'eth_blockNumber' ? '0x1400' : []),
    });
    expect(b.restore(path)).toBe(true);
    const r = b.search('lock', 10);
    expect(r.index).toEqual({ tokens: 2, ready: true, toBlock: '4999' });
    expect(r.items.map((i) => i.symbol)).toEqual(['LOCK', 'LOCKY']);
    expect(r.items[1]).toEqual({ address: A(2), symbol: 'LOCKY', name: 'Locky', decimals: 6, sources: ['hoodlock', 'pons-v3'] });
    await b.refresh();
    const logs = calls.filter((c) => c.method === 'eth_getLogs').map((c) => Number(BigInt((c.params[0] as { fromBlock: string }).fromBlock)));
    expect(Math.min(...logs)).toBe(5000);
  });

  it('a tampered or foreign snapshot is checked like RPC data (or ignored as a whole)', () => {
    const path = join(dirPath, 'bad.json');
    writeFileSync(
      path,
      JSON.stringify({
        v: SNAPSHOT_VERSION,
        chainId: 4663,
        scannedTo: '10',
        lockedAfter: -1,
        nextBlock: { 'pons-v3': '7' },
        entries: [
          [A(1), 'GOOD', 'fine', 18, 'pons-v3', 1],
          [A(2), 'U‮SDT', 'Te​ther', 6, 'pons-v3', 2], // bidi / zero-width: stripped
          ['0xNOTANADDRESS', 'X', 'x', 18, 'pons-v3', 3],
          [A(4), 'BIGDEC', 'x', 99, 'pons-v3', 4],
          [A(5), 'NOSRC', 'x', 18, 'evil-source', 5],
          [A(6), 'BADRANK', 'x', 18, 'pons-v3', -1],
          'not a row',
        ],
        pending: [[A(7), 'pons-v3', 1], [A(8), 'nope', 1]],
        rejected: [A(9), 42],
      }),
    );
    const d = new TokenDirectory({ chainId: 4663, rpc: noRpc, launchSources: SRC });
    expect(d.restore(path)).toBe(true);
    expect(d.stats).toMatchObject({ tokens: 2, pending: 1, rejected: 1 });
    expect(d.search(A(2), 1).items[0]).toMatchObject({ symbol: 'USDT', name: 'Tether' });
    // nextBlock below the source's start block is raised to it.
    expect(JSON.parse(d.snapshot()).nextBlock).toEqual({ 'pons-v3': '100' });

    for (const bad of [{ v: 999 }, { v: SNAPSHOT_VERSION, chainId: 1 }, { v: SNAPSHOT_VERSION, chainId: 4663, nextBlock: { 'pons-v3': '-1' } }]) {
      writeFileSync(path, JSON.stringify(bad));
      const e = new TokenDirectory({ chainId: 4663, rpc: noRpc, launchSources: SRC });
      expect(e.restore(path)).toBe(false);
      expect(e.stats).toMatchObject({ tokens: 0, ready: false });
    }
    writeFileSync(path, '{not json');
    expect(new TokenDirectory({ chainId: 4663, rpc: noRpc, launchSources: SRC }).restore(path)).toBe(false);
    expect(new TokenDirectory({ chainId: 4663, rpc: noRpc, launchSources: SRC }).restore(join(dirPath, 'missing.json'))).toBe(false);
  });

  it('a full pass writes the snapshot (atomically) when a path is configured', async () => {
    const path = join(dirPath, 'pass.json');
    const d = new TokenDirectory({ chainId: 4663, launchSources: SRC, snapshotPath: path, confirmations: 0n, rpc: async (m) => (m === 'eth_blockNumber' ? '0x200' : []) });
    await d.refresh();
    const j = JSON.parse(readFileSync(path, 'utf8'));
    expect(j).toMatchObject({ v: SNAPSHOT_VERSION, chainId: 4663, scannedTo: '512', nextBlock: { 'pons-v3': '513' } });
  });
});

describe('RT6-API-03 ipfs logo path traversal', () => {
  const g = 'https://gateway.example';
  const CID = 'bafkreif7k6vl5ls52l45iq7pnveohsaul7qhwg4xqpaff72cn4urq5x66q';
  it('percent-encoded dot segments cannot leave /ipfs/<cid> (was: any path on the gateway, e.g. /ipns/<name>)', () => {
    for (const p of ['%2e%2e', '%2E%2e', '.%2e', '%2e.', '%2e']) {
      expect(resolveLogoUrl(`ipfs://${CID}/${p}/${p}/ipns/evil.example`, g), p).toBeNull();
    }
    expect(resolveLogoUrl(`ipfs://${CID}/logo%20v2.png`, g)?.toString()).toBe(`${g}/ipfs/${CID}/logo%20v2.png`);
    expect(resolveLogoUrl(`ipfs://${CID}/a.b..c`, g)?.toString()).toBe(`${g}/ipfs/${CID}/a.b..c`);
  });
});

describe('RT6-API-04 logo decodes count against the download slots', () => {
  it('a slow decode keeps its slot: a second logo waits (busy) instead of decoding in parallel', async () => {
    const { createServer } = await import('node:http');
    const { TokenLogoService, TokenLogoBusyError } = await import('./tokenLogo.ts');
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
    const srv = createServer((_q, r) => r.writeHead(200, { 'content-type': 'image/png' }).end(png));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    let release!: () => void;
    const decoding = new Promise<void>((r) => (release = r));
    let decodes = 0;
    const fakeSharp = Object.assign(
      () => ({
        metadata: async () => {
          decodes++;
          await decoding;
          throw new Error('stop here');
        },
      }),
      { block: () => {}, unblock: () => {} },
    ) as unknown as ConstructorParameters<typeof TokenLogoService>[0]['sharp'];
    const reader = {
      readContract: (async (a: { functionName: string; args?: readonly unknown[]; address: string }) => {
        if (a.functionName === 'getLaunchedToken') return { exists: true, token: a.args![0] as string };
        if (a.functionName === 'getTokenInfo') return [A(0), 'https://logo.example/x.png', '', {}];
        if (a.functionName === 'name') return 'Some coin';
        if (a.functionName === 'symbol') return 'SOMEC';
        throw new Error('revert');
      }) as never,
    };
    const svc = new TokenLogoService({
      readers: { 4663: reader },
      sharp: fakeSharp,
      maxInFlight: 1,
      resolveUrl: () => new URL(`http://127.0.0.1:${port}/logo.png`),
      fetchOptions: { insecureHttpForTests: true, allowAddress: () => true },
    });
    const first = svc.get(4663, A(0xabc1));
    for (let i = 0; i < 100 && decodes === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(decodes).toBe(1);
    await expect(svc.get(4663, A(0xabc2))).rejects.toBeInstanceOf(TokenLogoBusyError);
    release();
    expect(await first).toEqual({ kind: 'none', reason: 'bad_image' });
    expect(svc.cacheStats.downloadsInFlight).toBe(0);
    srv.close();
  });
});
