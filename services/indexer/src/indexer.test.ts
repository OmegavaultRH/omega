import { describe, it, expect, beforeEach } from 'vitest';
import type { Abi, Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, migrate, schemaVersion, type Db } from './db.ts';
import { runIndexer, rollbackTo, findDeploymentBlock, type SourceConfig } from './indexer.ts';
import { FakeChain } from './testing/fakeChain.ts';
import { politeRpc, TokenBucket, classifyRpcError, backoffDelay } from './rpc.ts';
import { queryEvents, sourceStatus, reorgCount, recentJobs } from './store.ts';
import { FeeCollector_ABI } from './abi/economics.ts';
import { redactText } from './redact.ts';
import { decodeLog } from './decode.ts';

const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const COLLECTOR = '0x00000000000000000000000000000000000000cc' as Hex;
const TOKEN = '0x00000000000000000000000000000000000000f1' as Hex;
const ALICE = '0x000000000000000000000000000000000000a11c' as Hex;
const abi = HOODLOCK_ABI as unknown as Abi;

const src: SourceConfig = { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true };
const fc: SourceConfig = { id: 'fc', chainId: 31337, address: COLLECTOR, contract: 'FeeCollector', kind: 'economics', startBlock: 1n };

function locked(id: bigint, amount = 100n) {
  return { address: LOCKER, abi, eventName: 'Locked', args: { id, owner: ALICE, token: TOKEN, amount, unlockTime: 2_000_000_000n } };
}

let db: Db;
let chain: FakeChain;
beforeEach(() => {
  db = openDb(':memory:');
  chain = new FakeChain();
});

describe('migrations', () => {
  it('applies once and is idempotent', () => {
    expect(schemaVersion(db)).toBe(5);
    expect(migrate(db)).toEqual([]);
  });
});

describe('ingestion', () => {
  it('indexes events up to the finalized cutoff only', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(5);
    chain.mineWithLogs([locked(1n)]);
    chain.finalizedDepth = 2n; // block 7 holds lock 1; finalized = 9 - 2 = 7 → included
    chain.mine(2);
    chain.mineWithLogs([locked(2n)]); // block 10, not final
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], pageSize: 3n });
    expect(r.head).toBe(8n);
    expect(r.headSource).toBe('finalized_tag');
    expect(queryEvents(db, { contract: 'RobinhoodLocker' }).map((e) => e.args.id)).toEqual(['0', '1']);
    expect(r.complete).toBe(true);
  });

  it('is idempotent: re-running and re-reading a range inserts nothing new', async () => {
    chain.mineWithLogs([locked(0n), locked(1n)]);
    chain.mine(3);
    const a = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(a.inserted).toBe(2);
    // Force a re-read by rewinding the checkpoint (simulates a crash before checkpoint write).
    db.prepare(`UPDATE checkpoints SET block_number = 0, block_hash = ''`).run();
    const b = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(b.inserted).toBe(0);
    expect(b.duplicates).toBe(2);
    expect(queryEvents(db).length).toBe(2);
  });

  it('decodes economics events with string-encoded uints', async () => {
    const key = ('0x' + '11'.repeat(32)) as Hex;
    chain.mineWithLogs([
      {
        address: COLLECTOR,
        abi: FeeCollector_ABI as unknown as Abi,
        eventName: 'FeeReceived',
        args: { key, productId: ('0x' + '22'.repeat(32)) as Hex, receiptId: ('0x' + '33'.repeat(32)) as Hex, asset: TOKEN, amount: 12345678901234567890n, blockNumber: 1n, timestamp: 5n },
      },
    ]);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [fc] });
    const [e] = queryEvents(db, { contract: 'FeeCollector' });
    expect(e!.name).toBe('FeeReceived');
    expect(e!.args.amount).toBe('12345678901234567890');
    expect(e!.args.asset).toBe(TOKEN);
  });

  it('records block timestamps from headers, or from logs when the node provides them', async () => {
    chain.mineWithLogs([locked(0n)], 1_700_000_100n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(queryEvents(db)[0]!.blockTimestamp).toBe(1_700_000_100n);
    const db2 = openDb(':memory:');
    chain.includeLogTimestamps = true;
    const before = chain.calls.getBlock;
    await runIndexer({ db: db2, rpc: chain, chainId: 31337, sources: [src], trustLogTimestamps: true });
    expect(queryEvents(db2)[0]!.blockTimestamp).toBe(1_700_000_100n);
    // Only head + page-end headers (no per-log header fetch).
    expect(chain.calls.getBlock - before).toBeLessThanOrEqual(3);
  });

  it('ignores zero blockTimestamp in logs (Nitro returns 0x0) and fetches the header', async () => {
    chain.mineWithLogs([locked(0n)], 1_700_000_200n);
    const zeroTs = { ...chain, chainId: chain.chainId.bind(chain), getBlock: chain.getBlock.bind(chain), getLogs: async (q: Parameters<FakeChain['getLogs']>[0]) => (await chain.getLogs(q)).map((l) => ({ ...l, blockTimestamp: 0n })) };
    await runIndexer({ db, rpc: zeroTs, chainId: 31337, sources: [src], trustLogTimestamps: true });
    expect(queryEvents(db)[0]!.blockTimestamp).toBe(1_700_000_200n);
  });

  it('refuses an RPC on the wrong chain', async () => {
    await expect(runIndexer({ db, rpc: chain, chainId: 4663, sources: [] })).rejects.toThrow(/expected 4663/);
    expect(recentJobs(db)[0]!.status).toBe('error');
  });

  it('bounds work per run with maxPages and resumes from the checkpoint', async () => {
    for (let i = 0; i < 10; i++) chain.mineWithLogs([locked(BigInt(i))]);
    const r1 = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], pageSize: 2n, maxPageSize: 2n, maxPages: 2 });
    expect(r1.complete).toBe(false);
    expect(r1.scannedTo).toBe(4n);
    const r2 = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], pageSize: 2n, maxPageSize: 2n });
    expect(r2.fromBlock).toBe(5n);
    expect(r2.complete).toBe(true);
    expect(queryEvents(db).length).toBe(10);
  });

  it('backfills a source added later with an earlier start block', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(4);
    chain.mineWithLogs([locked(1n)]);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [{ ...src, startBlock: 4n }] });
    expect(queryEvents(db).length).toBe(1);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [{ ...src, startBlock: 1n }] });
    expect(queryEvents(db).map((e) => e.args.id)).toEqual(['0', '1']);
  });
});

describe('RPC failures', () => {
  it('halves the page size on range errors and grows it again', async () => {
    for (let i = 0; i < 40; i++) chain.mineWithLogs([locked(BigInt(i))]);
    chain.maxRange = 8n;
    const logs: string[] = [];
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], pageSize: 64n, maxPageSize: 64n, log: (m) => logs.push(m) });
    expect(logs.filter((m) => m === 'shrinking page size').length).toBeGreaterThanOrEqual(3);
    expect(queryEvents(db).length).toBe(40);
    expect(r.complete).toBe(true);
  });

  it('backs off on 429 and keeps going', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.rateLimitNext = 3;
    const slept: number[] = [];
    const rpc = politeRpc(chain, { maxRps: 1000, burst: 1000, sleep: async (ms) => void slept.push(ms), backoff: { baseMs: 10, maxMs: 100, maxAttempts: 6, random: () => 0.5 } });
    await runIndexer({ db, rpc, chainId: 31337, sources: [src] });
    expect(rpc.stats.rateLimited).toBe(3);
    expect(slept.length).toBe(3);
    expect(queryEvents(db).length).toBe(1);
  });

  it('gives up after maxAttempts and records a redacted job error', async () => {
    chain.rateLimitNext = 100;
    const rpc = politeRpc(chain, { maxRps: 1000, burst: 1000, sleep: async () => {}, backoff: { baseMs: 1, maxMs: 1, maxAttempts: 3 } });
    await expect(runIndexer({ db, rpc, chainId: 31337, sources: [src] })).rejects.toThrow(/429/);
    expect(recentJobs(db)[0]!.error).toMatch(/429/);
  });

  it('classifies common provider errors', () => {
    expect(classifyRpcError(new Error('Too Many Requests'))).toBe('rate_limited');
    expect(classifyRpcError(new Error('query returned more than 10000 results'))).toBe('range_too_large');
    expect(classifyRpcError(new Error('block range is too wide'))).toBe('range_too_large');
    expect(classifyRpcError(new Error('The request took too long to respond. timed out'))).toBe('timeout');
    expect(classifyRpcError(new Error('fetch failed'))).toBe('transient');
    expect(classifyRpcError(new Error('invalid argument'))).toBe('fatal');
  });

  it('token bucket enforces the rate', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const b = new TokenBucket(4, 1, () => t, async (ms) => {
      sleeps.push(ms);
      t += ms;
    });
    for (let i = 0; i < 5; i++) await b.take();
    // 5 takes at 4/s with burst 1: ≥ 1 s elapsed.
    expect(t).toBeGreaterThanOrEqual(1000);
    expect(backoffDelay(3, { baseMs: 100, maxMs: 10_000, maxAttempts: 5, random: () => 0 })).toBe(400);
  });
});

describe('reorgs', () => {
  it('detects a reorg of indexed (unfinalized) blocks via stored hashes and rolls back', async () => {
    chain.mineWithLogs([locked(0n)]); // 1
    chain.mineWithLogs([locked(1n)]); // 2
    chain.mineWithLogs([locked(2n)]); // 3
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest' });
    expect(queryEvents(db).length).toBe(3);
    // Replace blocks 2..3 with a different branch: lock 1' only.
    chain.reorg(1n, 0);
    chain.mineWithLogs([locked(7n)]);
    chain.mine(2);
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest' });
    expect(r.reorgs).toBe(1);
    expect(queryEvents(db).map((e) => e.args.id)).toEqual(['0', '7']);
    expect(reorgCount(db)).toBe(1);
  });

  it('parent-hash check catches a reorg of the checkpoint block between pages', async () => {
    chain.mine(4);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest' });
    // Checkpoint header 4 stored. Rewrite 3..4 and extend.
    chain.reorg(2n, 3);
    chain.mineWithLogs([locked(9n)]);
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest' });
    expect(r.reorgs).toBeGreaterThanOrEqual(1);
    expect(queryEvents(db).map((e) => e.args.id)).toEqual(['9']);
    // Stored head hash equals the canonical chain.
    const s = sourceStatus(db)[0]!;
    expect(s.checkpointHash).toBe((await chain.getBlock(s.checkpointBlock))!.hash.toLowerCase());
  });

  it('rollbackTo removes events/blocks above the ancestor and rewinds checkpoints', async () => {
    for (let i = 0; i < 5; i++) chain.mineWithLogs([locked(BigInt(i))]);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    const removed = rollbackTo(db, 31337, 2n);
    expect(removed).toBe(3);
    expect(sourceStatus(db)[0]!.checkpointBlock).toBe(2n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(queryEvents(db).length).toBe(5);
  });

  it('refuses a reorg deeper than the window instead of guessing', async () => {
    for (let i = 0; i < 10; i++) chain.mineWithLogs([locked(BigInt(i))]);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest' });
    chain.reorg(0n, 12);
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], cutoff: 'latest', reorgWindow: 3n })).rejects.toThrow(/no canonical ancestor/);
  });
});

describe('misc', () => {
  it('finds a deployment block by binary search over getCode', async () => {
    const rpc = { ...chain, chainId: chain.chainId.bind(chain), getBlock: chain.getBlock.bind(chain), getLogs: chain.getLogs.bind(chain), getCode: async (_a: Hex, b: bigint) => (b >= 777n ? ('0x60' as Hex) : ('0x' as Hex)) };
    expect(await findDeploymentBlock(rpc, LOCKER, 0n, 10_000n)).toBe(777n);
  });

  it('redacts addresses, URLs and long hex in error text', () => {
    const s = redactText(`failed https://user:pw@rpc.example.com/v1/KEY for ${ALICE} tx 0x${'ab'.repeat(32)}`);
    expect(s).not.toContain('KEY');
    expect(s).not.toContain(ALICE);
    expect(s).toContain('<rpc:rpc.example.com>');
  });

  it('returns null for logs that do not match the ABI', () => {
    expect(decodeLog('RobinhoodLocker', { topics: [('0x' + '99'.repeat(32)) as Hex], data: '0x' })).toBeNull();
  });
});

describe('finalized cutoff', () => {
  const noTag = (c: FakeChain, err: Error) => {
    const orig = c.getBlock.bind(c);
    c.getBlock = async (tag) => { if (tag === 'finalized') throw err; return orig(tag); };
  };

  it('records the cutoff source used by the run', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(3);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(sourceStatus(db)[0]!.headSource).toBe('finalized_tag');
  });

  it('refuses to index when the node rejects the finalized tag and no fallback was opted into', async () => {
    chain.mine(5);
    noTag(chain, new Error('invalid argument 0: tag not supported'));
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] })).rejects.toThrow(/finalized/);
    expect(sourceStatus(db)[0]!.headSource).toBeNull();
  });

  it('uses the depth fallback only when opted in, and records it', async () => {
    chain.mine(20);
    noTag(chain, new Error('invalid argument 0: tag not supported'));
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], finalizedFallbackDepth: 5n });
    expect(r.headSource).toBe('depth_fallback');
    expect(sourceStatus(db)[0]!.headSource).toBe('depth_fallback');
  });

  it('never downgrades the cutoff on a transient error from the finalized call', async () => {
    chain.mine(20);
    noTag(chain, new Error('fetch failed'));
    await expect(
      runIndexer({ db, rpc: chain, chainId: 31337, sources: [src], finalizedFallbackDepth: 5n }),
    ).rejects.toThrow(/fetch failed/);
  });
});
