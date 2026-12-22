/**
 * Red-team round 2 for the indexer. Lying providers are modelled
 * by wrapping FakeChain; the response-size cap runs against a local HTTP server on an ephemeral port. Each test
 * failed against the code before the fix.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Abi, Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, type Db } from './db.ts';
import { runIndexer, type SourceConfig } from './indexer.ts';
import { FakeChain } from './testing/fakeChain.ts';
import { boundedFetch, classifyRpcError, createViemRpc, type IndexerRpc } from './rpc.ts';
import { queryEvents } from './store.ts';

const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const OTHER = '0x00000000000000000000000000000000000000bb' as Hex;
const TOKEN = '0x00000000000000000000000000000000000000f1' as Hex;
const ALICE = '0x000000000000000000000000000000000000a11c' as Hex;
const abi = HOODLOCK_ABI as unknown as Abi;
const src: SourceConfig = { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true };
const locked = (id: bigint, address: Hex = LOCKER) => ({ address, abi, eventName: 'Locked', args: { id, owner: ALICE, token: TOKEN, amount: 100n, unlockTime: 2_000_000_000n } });

function wrap(inner: IndexerRpc, getLogs: IndexerRpc['getLogs']): IndexerRpc {
  return { chainId: () => inner.chainId(), getBlock: (t) => inner.getBlock(t), getLogs };
}

let db: Db;
let chain: FakeChain;
beforeEach(() => {
  db = openDb(':memory:');
  chain = new FakeChain();
});

describe('IDX-11 provider marks a real log `removed` (or returns foreign logs)', () => {
  it('a `removed: true` log in a fixed-range getLogs fails the page instead of silently dropping the event', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mineWithLogs([locked(1n)]);
    chain.mine(3);
    const liar = wrap(chain, async (q) => (await chain.getLogs(q)).map((l, i) => (i === 1 ? { ...l, removed: true } : l)));
    // Before the fix: the run succeeded with 1 event, the checkpoint passed block 2 and lock #1 was lost for good.
    await expect(runIndexer({ db, rpc: liar, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
    expect(queryEvents(db, {})).toEqual([]);
    // An honest provider then indexes both.
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(queryEvents(db, {}).length).toBe(2);
  });

  it('a log of an address that was not requested fails the page', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(3);
    const other = chain.blocks.find((b) => b.number === 1n)!;
    const liar = wrap(chain, async (q) => [...(await chain.getLogs(q)), { ...(await chain.getLogs(q))[0]!, address: OTHER, logIndex: 7, blockHash: other.hash }]);
    await expect(runIndexer({ db, rpc: liar, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
  });
});

describe('IDX-12 oversized RPC responses', () => {
  const servers: Server[] = [];
  afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
  async function rpcServer(bytes: number, withLength: boolean) {
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        if (method === 'eth_chainId') return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x7a69' }));
        // A "page" of padding: valid JSON, far larger than the cap.
        const payload = `{"jsonrpc":"2.0","id":${id},"result":[],"pad":"${'x'.repeat(bytes)}"}`;
        res.writeHead(200, { 'content-type': 'application/json', ...(withLength ? { 'content-length': String(Buffer.byteLength(payload)) } : {}) });
        // Stream in chunks so the client sees a long body.
        let o = 0;
        const step = () => {
          while (o < payload.length) {
            const ok = res.write(payload.slice(o, (o += 1 << 16)));
            if (!ok) return res.once('drain', step);
          }
          res.end();
        };
        step();
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it('stops reading a chunked body past the cap and classifies it as range_too_large (page is split)', async () => {
    const url = await rpcServer(8 * 1024 * 1024, false);
    const rpc = createViemRpc(31337, url, 10_000, 1024 * 1024);
    const e = await rpc.getLogs({ address: LOCKER, fromBlock: 1n, toBlock: 2n }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(classifyRpcError(e)).toBe('range_too_large');
  });

  it('refuses a declared Content-Length above the cap without reading the body', async () => {
    const url = await rpcServer(4 * 1024 * 1024, true);
    const f = boundedFetch(1024 * 1024);
    await expect(f(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [] }) })).rejects.toThrow(/response size/);
  });

  it('passes ordinary responses through unchanged', async () => {
    const url = await rpcServer(10, true);
    const rpc = createViemRpc(31337, url, 10_000, 1024 * 1024);
    expect(await rpc.chainId()).toBe(31337);
  });
});

describe('SVC-04 queryEvents plan with several event names', () => {
  it('uses the contract index, not a scan of every event of the chain', () => {
    const d = openDb(':memory:');
    const sql: string[] = [];
    const spy = new Proxy(d, { get: (t, k) => (k === 'prepare' ? (s: string) => (sql.push(s), t.prepare(s)) : Reflect.get(t, k)?.bind?.(t) ?? Reflect.get(t, k)) });
    queryEvents(spy, { chainId: 4663, contract: 'FeeCollector', names: ['ReceiptSettled', 'ReceiptRefunded'] });
    const plan = (d.prepare(`EXPLAIN QUERY PLAN ${sql.at(-1)}`).all(4663, 'FeeCollector', 'ReceiptSettled', 'ReceiptRefunded') as { detail: string }[]).map((r) => r.detail).join(' | ');
    // Before: "SEARCH events USING INDEX events_by_block (chain_id=?)" — every event of the chain.
    expect(plan).toMatch(/events_by_contract \(chain_id=\? AND contract=\?/);
    // Queries without a chain or contract still work (no INDEXED BY that SQLite cannot honour).
    expect(() => queryEvents(d, { contract: 'FeeCollector' })).not.toThrow();
    expect(() => queryEvents(d, {})).not.toThrow();
  });
});

describe('IDX-13 permissionless factories grow the address list past a provider limit', () => {
  it('more sources than one query may name are split across queries; nothing is lost', async () => {
    // A provider that refuses more than 3 addresses per eth_getLogs (real ones cap the list or the body size).
    const many = Array.from({ length: 8 }, (_, i) => `0x00000000000000000000000000000000000001${i.toString(16).padStart(2, '0')}` as Hex);
    chain.mineWithLogs(many.map((a, i) => locked(BigInt(i), a)));
    chain.mine(3);
    const sizes: number[] = [];
    const capped = wrap(chain, async (q) => {
      const n = Array.isArray(q.address) ? q.address.length : 1;
      sizes.push(n);
      if (n > 3) throw new Error('query returned more than 10000 results; too many addresses');
      return chain.getLogs(q);
    });
    const sources = many.map((a, i) => ({ ...src, id: `hl${i}`, address: a }));
    // Before the fix: one query with all 8 addresses, refused on every page; the run failed and the index stalled.
    const res = await runIndexer({ db, rpc: capped, chainId: 31337, sources, maxAddressesPerQuery: 3 });
    expect(res.complete).toBe(true);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(3);
    expect(queryEvents(db, {}).length).toBe(8);
  });
});
