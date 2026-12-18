/**
 * Red-team PoCs for the indexer. Each test models a lying, lagging or
 * concurrent participant and asserts the safe behaviour. They failed before the fixes and are kept as regressions.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, toHex, type Abi, type Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, migrate, MIGRATIONS, type Db } from './db.ts';
import { runIndexer, rollbackTo, IndexerError, type SourceConfig } from './indexer.ts';
import { FakeChain, makeLog } from './testing/fakeChain.ts';
import type { IndexerRpc, RawLog } from './rpc.ts';
import { queryEvents, reorgCount } from './store.ts';
import { redactText } from './redact.ts';
import { decodeLog } from './decode.ts';

const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const TOKEN = '0x00000000000000000000000000000000000000f1' as Hex;
const ALICE = '0x000000000000000000000000000000000000a11c' as Hex;
const abi = HOODLOCK_ABI as unknown as Abi;
const src: SourceConfig = { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true };
const locked = (id: bigint) => ({ address: LOCKER, abi, eventName: 'Locked', args: { id, owner: ALICE, token: TOKEN, amount: 100n, unlockTime: 2_000_000_000n } });
const lockedLog = (id: bigint, b: { number: bigint; hash: Hex }, logIndex: number): RawLog => makeLog(abi, 'Locked', locked(id).args, LOCKER, b, logIndex);
const blockOf = (c: FakeChain, n: bigint) => c.blocks.find((b) => b.number === n)!;

/** Wrap an RPC, overriding selected methods. */
function wrap(inner: IndexerRpc, over: Partial<IndexerRpc>): IndexerRpc {
  return { chainId: over.chainId ?? (() => inner.chainId()), getBlock: over.getBlock ?? ((t) => inner.getBlock(t)), getLogs: over.getLogs ?? ((q) => inner.getLogs(q)) };
}

let db: Db;
let chain: FakeChain;
beforeEach(() => {
  db = openDb(':memory:');
  chain = new FakeChain();
});

describe('IDX-01 logs outside the requested page / beyond the cutoff', () => {
  it('rejects a log whose blockNumber is above the finalized cutoff instead of storing it', async () => {
    chain.mineWithLogs([locked(0n)]); // block 1
    chain.mine(9); // head 10
    chain.finalizedDepth = 5n; // finalized = 5
    // Lying RPC: returns, inside a 1..5 query, a log claiming to be in (canonical, unfinalized) block 9.
    blockOf(chain, 2n).logs.push(lockedLog(99n, blockOf(chain, 9n), 0));
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
    expect(queryEvents(db, {}).filter((e) => e.blockNumber > 5n)).toEqual([]);
  });

  it('rejects a log below the page start (would rewrite an already-indexed header)', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(3);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    chain.mine(3);
    blockOf(chain, 6n).logs.push(lockedLog(7n, blockOf(chain, 1n), 5));
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
  });
});

describe('IDX-02 duplicate (block, logIndex) from a lying RPC', () => {
  it('refuses a page with two different logs at the same block and logIndex', async () => {
    const b = chain.mineWithLogs([locked(0n)]);
    const dup = lockedLog(1n, b, 0);
    dup.transactionHash = keccak256(toHex('other tx'));
    b.logs.push(dup);
    chain.mine(2);
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
    // Before the fix both rows were stored; a (block, logIndex) cursor then silently skips one of them.
    expect(queryEvents(db, {}).length).toBe(0);
  });
});

describe('IDX-03 reorg storm / permanently inconsistent page', () => {
  it('gives up with inconsistent_page after a bounded number of retries instead of looping forever', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(3);
    let getLogs = 0;
    const liar = wrap(chain, {
      getLogs: async (q) => {
        if (++getLogs > 200) throw new Error('LIVELOCK: indexer never stops retrying');
        // Every answer carries a block hash that the headers never confirm.
        return (await chain.getLogs(q)).map((l) => ({ ...l, blockHash: keccak256(toHex(`flip:${getLogs}`)) }));
      },
    });
    const err = await runIndexer({ db, rpc: liar, chainId: 31337, sources: [src] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexerError);
    expect((err as IndexerError).code).toBe('inconsistent_page');
    expect(getLogs).toBeLessThan(20);
  });

  it('bounds rollbacks per run when the parent-hash check keeps flipping', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mine(3);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    chain.mine(5);
    let n = 0;
    const flip = wrap(chain, {
      getBlock: async (t) => {
        if (++n > 2000) throw new Error('LIVELOCK: rollback loop never ends');
        const h = await chain.getBlock(t);
        // Block 5 always reports a parent we never stored: every pass rolls back and re-ingests forever.
        if (h && typeof t === 'bigint' && t === 5n) return { ...h, parentHash: keccak256(toHex(`p:${n}`)) };
        return h;
      },
    });
    const err = await runIndexer({ db, rpc: flip, chainId: 31337, sources: [src], parentCheck: 'every_page', pageSize: 1n, maxPageSize: 1n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexerError);
    expect((err as IndexerError).code).toBe('reorg_storm');
    expect(n).toBeLessThan(200);
  });
});

describe('IDX-04 a lagging node (missing header) is not a reorg', () => {
  it('does not roll back events or supersede settlement snapshots when the node returns null for a stored block', async () => {
    for (let i = 0; i < 6; i++) chain.mineWithLogs([locked(BigInt(i))]);
    chain.mine(2);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    const before = queryEvents(db, {}).length;
    db.prepare(
      `INSERT INTO epoch_snapshots (chain_id, distributor, epoch, status, root, snapshot_hash, total_weight, from_block, to_block, to_block_hash, code_version, bundle, computed_at)
       VALUES (31337, '0xd', 1, 'computed', '0x0', '0xs', '0', 1, 8, '0x', 'v', '{}', '2026-12-14T00:00:00Z')`,
    ).run();
    // Load-balanced RPC: this backend is 5 blocks behind and simply does not have the newer headers yet.
    const lagging = wrap(chain, {
      getBlock: async (t) => {
        if (t === 'finalized' || t === 'latest') return chain.getBlock(3n);
        if (typeof t === 'bigint' && t > 3n) return null;
        return chain.getBlock(t);
      },
    });
    await expect(runIndexer({ db, rpc: lagging, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'no_head' });
    expect(queryEvents(db, {}).length).toBe(before);
    expect(reorgCount(db)).toBe(0);
    expect((db.prepare(`SELECT status FROM epoch_snapshots`).get() as { status: string }).status).toBe('computed');
  });
});

describe('IDX-05 two indexer processes on one database', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omega-redteam-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a page fetched before another process rolled back must not advance the checkpoint over the rolled-back range', async () => {
    const path = join(dir, 'idx.sqlite');
    const dbA = openDb(path);
    const dbB = openDb(path);
    for (let i = 0; i < 10; i++) chain.mineWithLogs([locked(BigInt(i))]); // blocks 1..10
    await runIndexer({ db: dbA, rpc: chain, chainId: 31337, sources: [src] });
    for (let i = 10; i < 15; i++) chain.mineWithLogs([locked(BigInt(i))]); // blocks 11..15
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inGetLogs = new Promise<void>((r) => (entered = r));
    let first = true;
    const slow = wrap(chain, {
      getLogs: async (q) => {
        if (first) {
          first = false;
          entered();
          await gate;
        }
        return chain.getLogs(q);
      },
    });
    const b = runIndexer({ db: dbB, rpc: slow, chainId: 31337, sources: [src] });
    await inGetLogs;
    // Process A (operator recovery or a reorg it detected) rolls back to block 5 while B holds a stale checkpoint.
    rollbackTo(dbA, 31337, 5n, { checkpointBlock: 10n, oldHash: 'x', newHash: 'y' });
    release();
    await b;
    await runIndexer({ db: dbA, rpc: chain, chainId: 31337, sources: [src] });
    const ids = queryEvents(dbA, {}).map((e) => Number(e.args.id));
    expect(ids).toEqual([...Array(15).keys()]); // before the fix: ids 5..9 (blocks 6..10) were lost forever
    dbA.close();
    dbB.close();
  });

  it('migrations re-check the applied set inside the write lock (two processes starting at once)', () => {
    const path = join(dir, 'mig.sqlite');
    const a = openDb(path);
    const b = openDb(path, { migrate: false });
    // B read schema_migrations before A committed: simulate the stale read.
    const realPrepare = b.prepare.bind(b);
    let stale = true;
    (b as unknown as { prepare: typeof b.prepare }).prepare = ((sql: string) => {
      if (stale && sql === 'SELECT version FROM schema_migrations') {
        stale = false;
        return { all: () => [] } as unknown as ReturnType<typeof b.prepare>;
      }
      return realPrepare(sql);
    }) as typeof b.prepare;
    expect(() => migrate(b, MIGRATIONS)).not.toThrow();
    a.close();
    b.close();
  });
});

describe('IDX-06 non-canonical or undecodable logs from a watched contract', () => {
  it('fails closed when a log with a known event topic does not decode (instead of silently skipping it)', async () => {
    const b = chain.mineWithLogs([]);
    const l = lockedLog(0n, b, 0);
    b.logs.push({ ...l, data: l.data.slice(0, 20) as Hex });
    chain.mine(2);
    await expect(runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
  });

  it('rejects non-canonical encodings (trailing data, extra topics) that viem strict mode accepts', () => {
    const l = lockedLog(1n, { number: 1n, hash: ('0x' + '11'.repeat(32)) as Hex }, 0);
    expect(decodeLog('RobinhoodLocker', l)).not.toBeNull();
    expect(decodeLog('RobinhoodLocker', { ...l, data: (l.data + 'ff'.repeat(64)) as Hex })).toBeNull();
    expect(decodeLog('RobinhoodLocker', { ...l, topics: [...l.topics, l.topics[1]!] })).toBeNull();
  });

  it('still counts logs with an unknown topic as undecoded without failing', async () => {
    const b = chain.mineWithLogs([locked(0n)]);
    b.logs.push({ ...lockedLog(1n, b, 1), topics: [keccak256(toHex('SomethingElse()'))] });
    chain.mine(2);
    const r = await runIndexer({ db, rpc: chain, chainId: 31337, sources: [src] });
    expect(r.undecoded).toBe(1);
    expect(r.inserted).toBe(1);
  });
});

describe('IDX-07 implausible head from the provider', () => {
  it('refuses a finalized head above 2^53 (block numbers are stored as JS numbers)', async () => {
    chain.mine(3);
    const huge = wrap(chain, { getBlock: async (t) => (t === 'finalized' ? { ...(await chain.getBlock(3n))!, number: 2n ** 60n } : chain.getBlock(t)) });
    await expect(runIndexer({ db, rpc: huge, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'no_head' });
  });
});

describe('IDX-08 redaction of provider secrets', () => {
  it('redacts websocket RPC URLs and bare api keys', () => {
    expect(redactText('connect wss://rpc.example/v2/SECRETKEY1234 failed')).not.toContain('SECRETKEY1234');
    expect(redactText('ws://x.io/KEYKEYKEY')).not.toContain('KEYKEYKEY');
    expect(redactText('bad apikey=abcd1234efgh')).not.toContain('abcd1234efgh');
    expect(redactText('https://user:pw@h.io/v3/KEY?apikey=K2')).toBe('<rpc:h.io>');
  });
});

describe('IDX-09 crash mid-page leaves no partial state (verification, not a bug)', () => {
  it('a throw inside the page transaction leaves events and checkpoints untouched', async () => {
    chain.mineWithLogs([locked(0n)]);
    chain.mineWithLogs([locked(1n)]);
    chain.mine(1);
    const zeroTs = wrap(chain, { getBlock: async (t) => (t === 2n ? { ...(await chain.getBlock(2n))!, timestamp: 0n } : chain.getBlock(t)) });
    await expect(runIndexer({ db, rpc: zeroTs, chainId: 31337, sources: [src] })).rejects.toMatchObject({ code: 'inconsistent_page' });
    expect(queryEvents(db, {}).length).toBe(0);
    expect((db.prepare('SELECT block_number FROM checkpoints').get() as { block_number: number }).block_number).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM blocks').get() as { n: number }).n).toBe(0);
  });
});
