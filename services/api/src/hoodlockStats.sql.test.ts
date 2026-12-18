/**
 * /v1/hoodlock/stats moved from a JS replay of every event to one SQL aggregate (data.ts `hoodlockStats`). The
 * former implementation is kept here, verbatim, as the reference: on every fixture both must serialise to the
 * same bytes. Fixtures include the awkward orders (withdraw before lock, re-lock of an id, extend before lock,
 * same-block log order, uint256 unlock times, unlock time equal to the indexed head) and random event soups.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HOODLOCK_DEPLOYMENTS } from '@omega/chain';
import { openDb, queryEvents, sourceHeads, eventCounts, type Db } from '@omega/indexer';
import * as D from './data.ts';

/** The pre-SQL implementation (copied unchanged from data.ts before the change). */
function legacyHoodlockStats(db: Db, chainId: number) {
  const dep = HOODLOCK_DEPLOYMENTS[chainId];
  const src = sourceHeads(db).find((s) => s.chainId === chainId && s.kind === 'hoodlock');
  if (!src) return { chainId, locker: dep?.address ?? null, indexed: false, totals: null, indexedRange: null, freshness: D.freshness(db, chainId) };
  const counts = eventCounts(db, chainId, 'RobinhoodLocker');
  const evs = queryEvents<Record<string, string>>(db, { chainId, contract: 'RobinhoodLocker', names: ['Locked', 'Withdrawn', 'LockOwnershipTransferred'] });
  const state = new Map<string, { token: string; withdrawn: boolean; unlockTime: bigint; owner: string }>();
  for (const e of evs) {
    if (e.name === 'Locked') state.set(e.args.id!, { token: e.args.token!, withdrawn: false, unlockTime: BigInt(e.args.unlockTime!), owner: e.args.owner! });
    else if (e.name === 'Withdrawn' && state.has(e.args.id!)) state.get(e.args.id!)!.withdrawn = true;
    else if (e.name === 'LockOwnershipTransferred' && state.has(e.args.id!)) state.get(e.args.id!)!.owner = e.args.to!;
  }
  for (const e of queryEvents<Record<string, string>>(db, { chainId, contract: 'RobinhoodLocker', names: ['Extended'] })) if (state.has(e.args.id!)) state.get(e.args.id!)!.unlockTime = BigInt(e.args.newUnlockTime!);
  const top = db.prepare('SELECT timestamp FROM blocks WHERE chain_id = ? AND number = ?').get(chainId, Number(src.checkpointBlock)) as { timestamp: number } | undefined;
  const asOf = top ? BigInt(top.timestamp) : null;
  const open = [...state.values()].filter((l) => !l.withdrawn);
  const range = db.prepare(`SELECT MIN(block_number) AS a, MAX(block_number) AS b FROM events WHERE chain_id = ? AND contract = 'RobinhoodLocker'`).get(chainId) as { a: number | null; b: number | null };
  return {
    chainId,
    locker: src.address,
    indexed: true,
    totals: {
      locksCreated: counts.Locked ?? 0,
      withdrawals: counts.Withdrawn ?? 0,
      extensions: counts.Extended ?? 0,
      ownershipTransfers: counts.LockOwnershipTransferred ?? 0,
      feeChanges: counts.FeeChanged ?? 0,
      notWithdrawn: open.length,
      stillLockedAtIndexedHead: asOf === null ? null : open.filter((l) => l.unlockTime > asOf).length,
      distinctTokens: new Set([...state.values()].map((l) => l.token)).size,
    },
    indexedRange: { fromBlock: src.startBlock.toString(), toBlock: src.checkpointBlock.toString(), toBlockTimestamp: asOf?.toString() ?? null, firstEventBlock: range.a?.toString() ?? null, lastEventBlock: range.b?.toString() ?? null },
    cutoff: D.cutoffLabel(src.headSource),
    freshness: D.freshness(db, chainId),
    notes: ['Counts are reconstructed from Locked/Withdrawn/Extended/LockOwnershipTransferred events, not from locksByOwner (which is not pruned on transfer).', D.hoodlockRewardsNote()],
  };
}

const CHAIN = 31337;
const HL = '0x00000000000000000000000000000000000000a1';
const HEAD = 1_000;
const AS_OF = 1_800_000_000;
const tok = (n: number) => '0x' + n.toString(16).padStart(40, '0');

type Ev = { block: number; log: number; name: string; args: Record<string, string>; chain?: number; contract?: string };

function fixture(evs: Ev[], opts: { headTimestamp?: number | null; source?: boolean } = {}): Db {
  const db = openDb(':memory:');
  if (opts.source !== false) {
    db.exec(`INSERT INTO sources VALUES ('hl', ${CHAIN}, '${HL}', 'RobinhoodLocker', 'hoodlock', 1, 1);
             INSERT INTO checkpoints VALUES ('hl', ${HEAD}, '0xhead', ${HEAD}, '2026-12-15T00:00:00Z', 'finalized_tag');`);
  }
  if (opts.headTimestamp !== null) db.prepare('INSERT INTO blocks VALUES (?, ?, ?, ?, ?)').run(CHAIN, HEAD, '0xhead', '0xparent', opts.headTimestamp ?? AS_OF);
  const ins = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  evs.forEach((e, i) => ins.run(e.chain ?? CHAIN, `0xb${e.block}`, `0xt${i}`, e.log, e.block, 1_700_000_000 + e.block, HL, 'hl', e.contract ?? 'RobinhoodLocker', e.name, JSON.stringify(e.args)));
  db.exec('COMMIT');
  return db;
}

const L = (block: number, log: number, id: string, token: number, unlockTime: string | number): Ev => ({ block, log, name: 'Locked', args: { id, owner: tok(1), token: tok(token), amount: '1', unlockTime: String(unlockTime) } });
const W = (block: number, log: number, id: string): Ev => ({ block, log, name: 'Withdrawn', args: { id, owner: tok(1), amount: '1' } });
const X = (block: number, log: number, id: string, newUnlockTime: string | number): Ev => ({ block, log, name: 'Extended', args: { id, newUnlockTime: String(newUnlockTime) } });
const T = (block: number, log: number, id: string): Ev => ({ block, log, name: 'LockOwnershipTransferred', args: { id, from: tok(1), to: tok(2) } });

function same(db: Db) {
  const a = JSON.stringify(legacyHoodlockStats(db, CHAIN));
  const b = JSON.stringify(D.hoodlockStats(db, CHAIN));
  expect(b).toBe(a);
  return JSON.parse(b) as ReturnType<typeof D.hoodlockStats>;
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
});
afterAll(() => {
  vi.useRealTimers();
});

describe('hoodlock stats: SQL aggregate is byte-compatible with the JS replay', () => {
  it('no source, and a source with no events', () => {
    same(fixture([], { source: false }));
    const s = same(fixture([]));
    expect(s.totals).toMatchObject({ notWithdrawn: 0, stillLockedAtIndexedHead: 0, distinctTokens: 0 });
  });

  it('ordinary lifecycle: lock, extend, transfer, withdraw', () => {
    const s = same(fixture([L(10, 0, '0', 1, AS_OF + 10), L(11, 0, '1', 2, AS_OF - 10), X(12, 0, '1', AS_OF + 99), T(13, 0, '0'), L(14, 0, '2', 1, AS_OF + 1), W(15, 0, '2'), { block: 16, log: 0, name: 'FeeChanged', args: { fee: '5' } }]));
    expect(s.totals).toEqual({ locksCreated: 3, withdrawals: 1, extensions: 1, ownershipTransfers: 1, feeChanges: 1, notWithdrawn: 2, stillLockedAtIndexedHead: 2, distinctTokens: 2 });
  });

  it('awkward orders: withdraw before lock, re-lock after withdraw, extend before lock, same-block log order, unknown ids', () => {
    same(fixture([
      W(5, 0, '7'), L(6, 0, '7', 1, AS_OF + 5), // withdraw before the lock is ignored
      L(10, 0, '8', 1, AS_OF + 5), W(11, 0, '8'), L(12, 0, '8', 3, AS_OF - 5), // re-lock reopens, token from last lock
      X(20, 0, '9', AS_OF + 50), L(21, 0, '9', 2, AS_OF - 50), // an extend applies whatever its position
      L(30, 5, '10', 1, AS_OF + 1), W(30, 4, '10'), // same block: withdraw has the lower log index → still open
      L(31, 1, '11', 1, AS_OF + 1), W(31, 2, '11'), // same block: withdraw after → withdrawn
      X(40, 0, '12', AS_OF + 1), W(41, 0, '13'), T(42, 0, '14'), // events for ids that never locked
      L(50, 0, '15', 4, AS_OF + 1), X(51, 0, '15', AS_OF + 500), X(52, 0, '15', AS_OF - 500), // last extend wins even if lower
      L(60, 0, '16', 5, AS_OF + 1), W(61, 0, '16'), W(62, 0, '16'), // double withdraw
      L(70, 0, '17', 5, AS_OF + 1), L(71, 0, '17', 6, AS_OF + 2), // double lock without withdraw
    ]));
  });

  it('unlock times: equal to the head, shorter, longer, uint256-sized, and with leading zeros', () => {
    same(fixture([
      L(10, 0, 'a', 1, AS_OF), // not > asOf
      L(11, 0, 'b', 1, AS_OF + 1),
      L(12, 0, 'c', 1, 999),
      L(13, 0, 'd', 1, '115792089237316195423570985008687907853269984665640564039457584007913129639935'),
      L(14, 0, 'e', 1, '18446744073709551617'), // 2^64 + 1
      L(15, 0, 'f', 1, 0),
      L(16, 0, 'g', 1, '0' + String(AS_OF + 3)),
      L(19, 0, 'i', 1, '00000000001'), // longer than the head timestamp, but smaller
      L(17, 0, 'h', 1, 1), X(18, 0, 'h', '340282366920938463463374607431768211456'), // 2^128
    ]));
    // A head timestamp of 0 and a missing head block (stillLockedAtIndexedHead = null).
    same(fixture([L(10, 0, 'a', 1, 0), L(11, 0, 'b', 1, 1)], { headTimestamp: 0 }));
    same(fixture([L(10, 0, 'a', 1, AS_OF + 1)], { headTimestamp: null }));
  });

  it('ignores other chains and other contracts', () => {
    const s = same(fixture([L(10, 0, '1', 1, AS_OF + 1), { ...L(11, 0, '2', 2, AS_OF + 1), chain: 4663 }, { ...W(12, 0, '1'), contract: 'OmegaVault' }]));
    expect(s.totals?.notWithdrawn).toBe(1);
  });

  it('random event soups (small id pool so ids collide), with and without the migration-4 index', () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let round = 0; round < 40; round++) {
      const evs: Ev[] = [];
      const ids = 1 + rnd(30);
      for (let i = 0, n = 20 + rnd(300); i < n; i++) {
        const block = 1 + rnd(200);
        const log = rnd(4);
        const id = String(rnd(ids));
        const t = AS_OF - 1_000 + rnd(2_000);
        const k = rnd(10);
        evs.push(k < 4 ? L(block, log, id, rnd(6), t) : k < 7 ? W(block, log, id) : k < 9 ? X(block, log, id, t) : T(block, log, id));
      }
      // Unique (block, log) per event, as on chain.
      const seen = new Set<string>();
      const uniq = evs.filter((e) => !seen.has(`${e.block}:${e.log}`) && seen.add(`${e.block}:${e.log}`));
      const db = fixture(uniq);
      same(db);
      db.exec('DROP INDEX events_hoodlock_by_id');
      same(db);
    }
  });

  it('uses the covering partial index, with no table lookups and no temp sort for the grouping', () => {
    const db = fixture([L(10, 0, '1', 1, AS_OF + 1)]);
    const spySql: string[] = [];
    const proxy = new Proxy(db, { get: (t, k) => (k === 'prepare' ? (s: string) => (spySql.push(s), t.prepare(s)) : typeof Reflect.get(t, k) === 'function' ? (Reflect.get(t, k) as Function).bind(t) : Reflect.get(t, k)) });
    D.hoodlockStats(proxy, CHAIN);
    const agg = spySql.find((s) => s.includes('GROUP BY json_extract'))!;
    expect(agg).toBeDefined();
    const plan = (db.prepare('EXPLAIN QUERY PLAN ' + agg).all({ chain: CHAIN, asOf: '1' }) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toContain('USING INDEX events_hoodlock_by_id');
    expect(plan).not.toContain('TEMP B-TREE FOR GROUP BY');
    expect(plan).not.toMatch(/SEARCH events USING INTEGER PRIMARY KEY/);
  });
});
