import { describe, it, expect } from 'vitest';
import type { Abi, Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { openDb, runIndexer, FakeChain, RewardDistributor_ABI, type SourceConfig } from '@omega/indexer';
import { computeEligibility, epochStart, epochEnd, epochAt, DEFAULT_EPOCH_ORIGIN, DEFAULT_EPOCH_LENGTH, type LockEvent, type EligibilityPolicy } from './eligibility.ts';
import { allocate } from './allocation.ts';
import { buildTree, getProof, verifyProof, leafHash, hashPair, ZERO_ROOT } from './merkle.ts';
import { computeSnapshot, verifySnapshot, canonicalJson } from './snapshot.ts';
import { computeEpoch, listSnapshots, latestSnapshot, runEpochJob, type SettlementConfig } from './epochs.ts';
import { reconcile, type ChainAssetState, type AssetLedger, type GlobalState } from './reconcile.ts';
import { planBuyback, failureBackoffSeconds, PROPOSED_BUYBACK_POLICY, TWAP_FLOOR_HEADROOM_BPS, type BuybackPolicy } from './buyback.ts';
import { settlementConfigFromEnv, loadSettlementEnv, GatedError } from './config.ts';

const OMEGA = '0x00000000000000000000000000000000000000e0' as Hex;
const OTHER = '0x00000000000000000000000000000000000000e1' as Hex;
const USDC = '0x00000000000000000000000000000000000000d0' as Hex;
const A = '0x000000000000000000000000000000000000000a' as Hex;
const B = '0x000000000000000000000000000000000000000b' as Hex;
const C = '0x000000000000000000000000000000000000000c' as Hex;
const DIST = '0x00000000000000000000000000000000000000d1' as Hex;
const LOCKER = '0x00000000000000000000000000000000000000aa' as Hex;
const DAY = 86_400n;

const policy: EligibilityPolicy = { epochOrigin: DEFAULT_EPOCH_ORIGIN, epochLength: DEFAULT_EPOCH_LENGTH, omegaToken: OMEGA };
const E = 2900n; // an epoch in 2025
const S = epochStart(policy, E);
const END = epochEnd(policy, E);

let bn = 1n;
const ev = (name: string, t: bigint, args: Record<string, unknown>): LockEvent => ({ name, blockNumber: bn++, logIndex: 0, timestamp: t, txHash: `0x${bn.toString(16).padStart(64, '0')}`, args });
const lock = (id: number, owner: Hex, amount: bigint, t: bigint, unlockTime: bigint, token: Hex = OMEGA) => ev('Locked', t, { id: String(id), owner, token, amount: String(amount), unlockTime: String(unlockTime) });
const w = (r: ReturnType<typeof computeEligibility>, a: Hex) => r.weights.get(a.toLowerCase()) ?? 0n;

describe('epochs', () => {
  it('default origin is a Monday 00:00 UTC and epochs are 7 days', () => {
    expect(new Date(Number(DEFAULT_EPOCH_ORIGIN) * 1000).toISOString()).toBe('1970-01-05T00:00:00.000Z');
    expect(new Date(Number(S) * 1000).getUTCDay()).toBe(1);
    expect(END - S).toBe(7n * DAY);
    expect(epochAt(policy, S)).toBe(E);
    expect(epochAt(policy, END - 1n)).toBe(E);
    expect(epochAt(policy, END)).toBe(E + 1n);
  });

  it('supports non-default (configurable) epoch origin/length', () => {
    const p = { ...policy, epochOrigin: 3600n * 5n, epochLength: DAY };
    const r = computeEligibility([lock(1, A, 10n, 0n, 10n ** 12n)], p, 100n);
    expect(r.end - r.start).toBe(DAY);
    expect(r.start).toBe(3600n * 5n + 100n * DAY);
    expect(() => computeEligibility([], { ...policy, epochLength: 3601n * 24n }, 0n)).toThrow(/invalid epoch config/);
  });
});

describe('time-weighted eligibility', () => {
  it('mid-epoch lock counts only the seconds after locking', () => {
    const r = computeEligibility([lock(1, A, 100n, S + DAY, END + 30n * DAY)], policy, E);
    expect(w(r, A)).toBe(100n * 6n * DAY);
  });

  it('a lock that started before the epoch is clipped to the epoch start', () => {
    const r = computeEligibility([lock(1, A, 5n, S - 30n * DAY, END + DAY)], policy, E);
    expect(w(r, A)).toBe(5n * 7n * DAY);
  });

  it('mid-epoch withdraw ends weight', () => {
    const r = computeEligibility([lock(1, A, 100n, S - DAY, S + 10n), ev('Withdrawn', S + 2n * DAY, { id: '1', owner: A, amount: '100' })], policy, E);
    // unlockTime S+10 → only 10 s eligible (policy item 5), withdraw later changes nothing
    expect(w(r, A)).toBe(100n * 10n);
  });

  it('withdraw before unlockTime is impossible onchain, but if seen it still ends weight at the withdraw time', () => {
    const r = computeEligibility([lock(1, A, 1n, S, END + DAY), ev('Withdrawn', S + DAY, { id: '1', owner: A, amount: '1' })], policy, E);
    expect(w(r, A)).toBe(DAY);
  });

  it('a lock past unlockTime is ineligible even if not withdrawn (policy item 5)', () => {
    const r = computeEligibility([lock(1, A, 7n, S - DAY, S + 3n * DAY)], policy, E);
    expect(w(r, A)).toBe(7n * 3n * DAY);
  });

  it('ownership transfer mid-epoch splits weight at the transfer time', () => {
    const r = computeEligibility([lock(1, A, 10n, S - DAY, END + DAY), ev('LockOwnershipTransferred', S + 2n * DAY, { id: '1', from: A, to: B })], policy, E);
    expect(w(r, A)).toBe(10n * 2n * DAY);
    expect(w(r, B)).toBe(10n * 5n * DAY);
    expect(r.totalWeight).toBe(10n * 7n * DAY);
  });

  it('multiple locks of one owner are summed; other tokens are ignored', () => {
    const r = computeEligibility(
      [lock(1, A, 10n, S, END + DAY), lock(2, A, 5n, S + DAY, END + DAY), lock(3, A, 999n, S, END + DAY, OTHER), lock(4, B, 1n, S, END + DAY)],
      policy,
      E,
    );
    expect(w(r, A)).toBe(10n * 7n * DAY + 5n * 6n * DAY);
    expect(w(r, B)).toBe(7n * DAY);
    expect(r.contributingLocks).toEqual(['1', '2', '4']);
  });

  it('extend before expiry changes nothing; extend after expiry resumes prospectively', () => {
    const before = computeEligibility([lock(1, A, 1n, S, END + DAY), ev('Extended', S + DAY, { id: '1', newUnlockTime: String(END + 9n * DAY) })], policy, E);
    expect(w(before, A)).toBe(7n * DAY);
    const after = computeEligibility([lock(1, A, 1n, S, S + DAY), ev('Extended', S + 3n * DAY, { id: '1', newUnlockTime: String(END + DAY) })], policy, E);
    expect(w(after, A)).toBe(DAY + 4n * DAY); // [S, S+1d) + [S+3d, END)
  });

  it('events at or after epochEnd are ignored (exact cutoff)', () => {
    const r = computeEligibility([lock(1, A, 1n, S, END + DAY), lock(2, B, 1n, END, END + DAY)], policy, E);
    expect(w(r, B)).toBe(0n);
    expect(r.eventsConsumed).toBe(1);
  });

  it('flags orphan events (indexing gap)', () => {
    const r = computeEligibility([ev('Withdrawn', S, { id: '77', owner: A, amount: '1' })], policy, E);
    expect(r.orphanEvents).toBe(1);
  });
});

describe('allocation', () => {
  it('is exact floor with deterministic dust', () => {
    const a = allocate(USDC, 10n, new Map([[A, 1n], [B, 1n], [C, 1n]]));
    expect(a.shares.map((s) => s.amount)).toEqual([3n, 3n, 3n]);
    expect(a.dust).toBe(1n);
    expect(a.distributed + a.dust).toBe(10n);
  });

  it('never over-allocates (randomised)', () => {
    let seed = 7n;
    const rnd = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n);
    for (let i = 0; i < 200; i++) {
      const m = new Map<string, bigint>();
      const n = Number(rnd() % 20n) + 1;
      for (let j = 0; j < n; j++) m.set(`0x${(j + 1).toString(16).padStart(40, '0')}`, rnd() % 10n ** 30n);
      const f = rnd() % 10n ** 24n;
      const a = allocate(USDC, f, m);
      expect(a.distributed + a.dust).toBe(f);
      expect(a.dust < BigInt(n) || a.retained).toBe(true);
    }
  });

  it('zero eligible supply retains the allocation (no leaves)', () => {
    const a = allocate(USDC, 1000n, new Map());
    expect(a.retained).toBe(true);
    expect(a.shares).toEqual([]);
  });
});

describe('merkle (RewardDistributor encoding)', () => {
  const leaf = (acct: Hex, amount: bigint) => leafHash({ chainId: 31337n, distributor: DIST, epoch: E, account: acct, asset: USDC, amount });

  it('verifies every proof for trees of many sizes', () => {
    for (const n of [1, 2, 3, 4, 5, 8, 17, 33]) {
      const leaves = Array.from({ length: n }, (_, i) => leaf(`0x${(i + 1).toString(16).padStart(40, '0')}` as Hex, BigInt(i + 1)));
      const t = buildTree(leaves);
      for (const l of leaves) expect(verifyProof(getProof(t, l), t.root, l)).toBe(true);
    }
  });

  it('single-leaf root equals the leaf; empty tree root is zero', () => {
    const l = leaf(A, 5n);
    expect(buildTree([l]).root).toBe(l);
    expect(buildTree([]).root).toBe(ZERO_ROOT);
  });

  it('rejects tampered amount / account / epoch / chain (failed claims)', () => {
    const leaves = [leaf(A, 5n), leaf(B, 6n), leaf(C, 7n)];
    const t = buildTree(leaves);
    const p = getProof(t, leaves[0]!);
    expect(verifyProof(p, t.root, leaf(A, 6n))).toBe(false);
    expect(verifyProof(p, t.root, leaf(B, 5n))).toBe(false);
    expect(verifyProof(p, t.root, leafHash({ chainId: 31337n, distributor: DIST, epoch: E + 1n, account: A, asset: USDC, amount: 5n }))).toBe(false);
    expect(verifyProof(p, t.root, leafHash({ chainId: 4663n, distributor: DIST, epoch: E, account: A, asset: USDC, amount: 5n }))).toBe(false);
    // An internal node cannot be presented as a leaf (double-hashed leaves).
    expect(verifyProof([], t.root, hashPair(leaves[0]!, leaves[1]!))).toBe(t.root === hashPair(leaves[0]!, leaves[1]!));
  });

  it('rejects duplicate leaves', () => {
    expect(() => buildTree([leaf(A, 1n), leaf(A, 1n)])).toThrow(/duplicate/);
  });
});

describe('snapshot bundle', () => {
  const fixedEvents = [lock(1, A, 10n, S, END + DAY), lock(2, B, 30n, S, END + DAY)];
  const inputs = () => ({
    chainId: 31337,
    distributor: DIST,
    locker: LOCKER,
    epoch: E,
    policy,
    lockEvents: fixedEvents,
    funding: [{ asset: USDC, amount: 1001n }],
    blockRange: { fromBlock: 1n, toBlock: 99n, toBlockHash: '0x' + '12'.repeat(32), toBlockTimestamp: END + 10n },
    codeVersion: 'sha256:test',
  });

  it('is reproducible and self-verifying', () => {
    const a = computeSnapshot(inputs());
    const b = computeSnapshot(inputs());
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(verifySnapshot(a).ok).toBe(true);
    expect(a.leaves.map((l) => l.amount)).toEqual([250n, 750n]);
    expect(a.allocations[0]!.dust).toBe(1n);
    for (const l of a.leaves) expect(verifyProof(l.proof, a.root, l.leaf)).toBe(true);
    const tampered = { ...a, leaves: a.leaves.map((l, i) => (i === 0 ? { ...l, amount: 251n } : l)) };
    expect(verifySnapshot(tampered).ok).toBe(false);
  });

  it('zero eligible supply → root 0, weight 0, funding retained', () => {
    const s = computeSnapshot({ ...inputs(), lockEvents: [lock(1, A, 10n, S, END + DAY, OTHER)] });
    expect(s.root).toBe(ZERO_ROOT);
    expect(s.proposal.totalEligibleWeight).toBe(0n);
    expect(s.proposal.proposable).toBe(true);
    expect(s.allocations[0]!.retainedZeroEligible).toBe(true);
  });

  it('refuses to compute an epoch that is not final in indexed data', () => {
    expect(() => computeSnapshot({ ...inputs(), blockRange: { ...inputs().blockRange, toBlockTimestamp: END - 1n } })).toThrow(/not final/);
  });

  it('weight without funding is not proposable (nothing to claim)', () => {
    const s = computeSnapshot({ ...inputs(), funding: [] });
    expect(s.proposal.proposable).toBe(false);
  });
});

// ------------------------------------------------------------------ DB-backed jobs (indexer → settlement)

const hl = HOODLOCK_ABI as unknown as Abi;
const rd = RewardDistributor_ABI as unknown as Abi;
function setup() {
  const db = openDb(':memory:');
  const chain = new FakeChain(31337, S - 10n * DAY, 3600n);
  const sources: SourceConfig[] = [
    { id: 'hl', chainId: 31337, address: LOCKER, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock: 1n, external: true },
    { id: 'rd', chainId: 31337, address: DIST, contract: 'RewardDistributor', kind: 'economics', startBlock: 1n },
  ];
  const cfg: SettlementConfig = { chainId: 31337, locker: LOCKER, distributor: DIST, omegaToken: OMEGA, epochOrigin: policy.epochOrigin, epochLength: policy.epochLength };
  const lockLog = (id: bigint, owner: Hex, amount: bigint) => ({ address: LOCKER, abi: hl, eventName: 'Locked', args: { id, owner, token: OMEGA, amount, unlockTime: END + 100n * DAY } });
  const fund = (epoch: bigint, amount: bigint) => ({ address: DIST, abi: rd, eventName: 'EpochFunded', args: { epoch, asset: USDC, amount, epochTotal: amount } });
  return { db, chain, sources, cfg, lockLog, fund };
}

describe('settlement jobs over indexed data', () => {
  it('computes, is idempotent, and reports not_final before the epoch is covered', async () => {
    const { db, chain, sources, cfg, lockLog, fund } = setup();
    chain.mineWithLogs([lockLog(1n, A, 100n)], S + DAY);
    chain.mineWithLogs([fund(E, 1000n)], S + 2n * DAY);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    expect(computeEpoch(db, cfg, E).status).toBe('not_final');
    chain.mine(1, END + 60n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    const r1 = computeEpoch(db, cfg, E);
    expect(r1.status).toBe('computed');
    const r2 = computeEpoch(db, cfg, E);
    expect(r2.status).toBe('unchanged');
    expect(listSnapshots(db).length).toBe(1);
    if (r1.status !== 'not_final') expect(r1.snapshot.leaves).toEqual([expect.objectContaining({ account: A.toLowerCase(), amount: 1000n })]);
  });

  it('late fees: funding settled after the epoch closed funds the next epoch, never re-opens the closed one', async () => {
    const { db, chain, sources, cfg, lockLog, fund } = setup();
    chain.mineWithLogs([lockLog(1n, A, 1n)], S);
    chain.mineWithLogs([fund(E, 500n)], S + DAY);
    // Fee received in the last minute of E but settled after close → EpochFunded(E+1) (contract uses currentEpoch()).
    chain.mineWithLogs([fund(E + 1n, 77n)], END + 3600n);
    chain.mine(1, epochEnd(policy, E + 1n) + 10n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    const res = runEpochJob(db, cfg, E);
    expect(res.map((r) => r.status)).toEqual(['computed', 'computed']);
    const s0 = latestSnapshot(db, 31337, DIST, E)!;
    const s1 = latestSnapshot(db, 31337, DIST, E + 1n)!;
    expect(s0.allocations[0]!.funding).toBe(500n);
    expect(s1.allocations[0]!.funding).toBe(77n);
  });

  it('delayed settlement: an epoch with no funding yet has weight but nothing proposable; later funding lands in a later epoch', async () => {
    const { db, chain, sources, cfg, lockLog } = setup();
    chain.mineWithLogs([lockLog(1n, A, 1n)], S);
    chain.mine(1, END + 1n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    const r = computeEpoch(db, cfg, E);
    expect(r.status).toBe('computed');
    if (r.status !== 'not_final') {
      expect(r.snapshot.totalWeight > 0n).toBe(true);
      expect(r.snapshot.proposal.proposable).toBe(false);
    }
  });

  it('reorg: rollback supersedes the snapshot and recomputation reflects the canonical chain', async () => {
    const { db, chain, sources, cfg, lockLog, fund } = setup();
    chain.mineWithLogs([lockLog(1n, A, 100n)], S);
    chain.mineWithLogs([fund(E, 1000n)], S + DAY);
    const forkPoint = chain.head;
    chain.mineWithLogs([lockLog(2n, B, 100n)], S + 2n * DAY); // will be reorged out
    chain.mine(1, END + 60n);
    await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    const before = computeEpoch(db, cfg, E);
    expect(before.status).toBe('computed');
    if (before.status !== 'computed') return;
    expect(before.snapshot.leaves.length).toBe(2);

    chain.reorg(forkPoint, 0);
    chain.mine(1, END + 120n);
    const ir = await runIndexer({ db, rpc: chain, chainId: 31337, sources, cutoff: 'latest' });
    expect(ir.reorgs).toBeGreaterThanOrEqual(1);
    expect(listSnapshots(db, { includeSuperseded: true })[0]!.status).toBe('superseded');
    const after = computeEpoch(db, cfg, E);
    expect(after.status).toBe('computed');
    if (after.status !== 'computed') return;
    expect(after.snapshot.leaves.map((l) => l.account)).toEqual([A.toLowerCase()]);
    expect(after.snapshot.root).not.toBe(before.snapshot.root);
  });
});

// ------------------------------------------------------------------ reconciliation

function consistent(): { chain: { assets: Map<string, ChainAssetState>; global: GlobalState }; indexed: { assets: Map<string, AssetLedger>; global: GlobalState } } {
  const settled = 1001n;
  const ledger: AssetLedger = {
    received: 1201n,
    refunded: 100n,
    settled,
    pending: 100n,
    routerCumulative: settled,
    routerToBuyback: 400n,
    routerToRewards: 500n,
    routerToTeam: 100n,
    routerDust: 1n,
    reserveCredited: 400n,
    reserveReleased: 150n,
    distributorCredited: 500n,
    teamCredited: 100n,
    teamWithdrawn: 40n,
    executorSpent: 150n,
    epochs: new Map([['5', { funding: 500n, claimed: 200n, retainedOut: 0n }]]),
    retained: 0n,
  };
  const chainAsset: ChainAssetState = { ...ledger, epochs: new Map(ledger.epochs), collectorBalance: 100n, reserveAccounted: 250n, distributorAccounted: 300n, teamAccounted: 60n };
  const global: GlobalState = { executorLockPurchased: 90n, burnQueued: 10n, burnSupplyBurned: 80n, burnIrrecoverable: 0n };
  return { chain: { assets: new Map([[USDC, chainAsset]]), global }, indexed: { assets: new Map([[USDC, ledger]]), global: { ...global } } };
}

describe('reconciliation', () => {
  it('a consistent state has no discrepancies', () => {
    const s = consistent();
    expect(reconcile(s.chain, s.indexed)).toEqual([]);
  });

  it('flags conservation, backing, share, and indexer mismatches', () => {
    const s = consistent();
    const c = s.chain.assets.get(USDC)!;
    c.collectorBalance = 99n; // backing shortfall
    c.teamCredited = 101n; // wrong share + bucket sum
    s.indexed.assets.get(USDC)!.received = 1200n; // indexer missed an event
    s.chain.global.burnQueued = 0n; // $LOCK conservation broken
    const checks = reconcile(s.chain, s.indexed).map((d) => d.check);
    expect(checks).toEqual(expect.arrayContaining(['2_backing', '3_buckets_plus_dust', '4_share_team', '8_team_ledger', '9_indexed_received', '6_lock_conservation']));
  });

  it('flags an epoch whose claims exceed funding', () => {
    const s = consistent();
    s.chain.assets.get(USDC)!.epochs.set('5', { funding: 500n, claimed: 600n, retainedOut: 0n });
    expect(reconcile(s.chain, s.indexed).map((d) => d.check)).toContain('7_epoch_bound');
  });

  it('discrepancy ids are deterministic', () => {
    const s = consistent();
    s.chain.assets.get(USDC)!.collectorBalance = 0n;
    expect(reconcile(s.chain, s.indexed)[0]!.id).toBe(reconcile(s.chain, s.indexed)[0]!.id);
  });
});

// ------------------------------------------------------------------ buyback planner

describe('buyback planner (proposal only)', () => {
  const ADAPTER = '0x00000000000000000000000000000000000000ad' as Hex;
  const live: BuybackPolicy = { ...PROPOSED_BUYBACK_POLICY, lockToken: '0x00000000000000000000000000000000000010c4', allowlistedAdapters: [ADAPTER], maxBatchIn: { [USDC]: 1000n } };
  const quotes = async (_a: Hex, amountIn: bigint) => ({ adapter: ADAPTER, quotedOut: amountIn * 2n, priceImpactBps: 10n, sources: ['pool-reserves', 'aggregator'], twapFloorOut: amountIn });

  it('is blocked while $LOCK is not set', async () => {
    const p = await planBuyback(USDC, 500n, PROPOSED_BUYBACK_POLICY, { lastAttemptAt: null, consecutiveFailures: 0 }, quotes, 1000n);
    expect(p.status).toBe('blocked');
    expect(p.calldata).toBeNull();
  });

  it('proposes a bounded quote with slippage floor and TTL, unsigned', async () => {
    const p = await planBuyback(USDC, 5000n, live, { lastAttemptAt: null, consecutiveFailures: 0 }, quotes, 1000n);
    expect(p.status).toBe('proposed');
    expect(p.quote).toMatchObject({ amountIn: 1000n, quotedOut: 2000n, minOut: 1980n, expiry: 1300n });
    expect(p.calldata?.startsWith('0x')).toBe(true);
    expect(p.signing).toBe('never: proposal only');
  });

  it('respects cadence, failure backoff and halving', async () => {
    expect((await planBuyback(USDC, 5000n, live, { lastAttemptAt: 900n, consecutiveFailures: 0 }, quotes, 1000n)).status).toBe('skipped');
    expect(failureBackoffSeconds(1)).toBe(900n);
    expect(failureBackoffSeconds(10)).toBe(21_600n);
    const p = await planBuyback(USDC, 5000n, live, { lastAttemptAt: 0n, consecutiveFailures: 2 }, quotes, 10_000n);
    expect(p.quote?.amountIn).toBe(500n);
  });

  it('skips on excessive price impact, missing quote, zero cap; blocks non-allowlisted adapters', async () => {
    const h = { lastAttemptAt: null, consecutiveFailures: 0 };
    expect((await planBuyback(USDC, 5000n, live, h, async () => ({ adapter: ADAPTER, quotedOut: 1n, priceImpactBps: 500n, sources: [] }), 0n)).status).toBe('skipped');
    expect((await planBuyback(USDC, 5000n, live, h, async () => null, 0n)).status).toBe('skipped');
    expect((await planBuyback(OTHER, 5000n, live, h, quotes, 0n)).status).toBe('skipped');
    expect((await planBuyback(USDC, 5000n, live, h, async () => ({ adapter: OTHER, quotedOut: 5n, priceImpactBps: 0n, sources: [] }), 0n)).status).toBe('blocked');
    expect((await planBuyback(USDC, 5000n, { ...live, maxSlippageBps: 2000n }, h, quotes, 0n)).status).toBe('blocked');
  });

  it('never proposes minOut below the executor TWAP floor, and skips when the floor is unreadable (RT-06)', async () => {
    const h = { lastAttemptAt: null, consecutiveFailures: 0 };
    const offMarket = async (_a: Hex, amountIn: bigint) => ({ adapter: ADAPTER, quotedOut: amountIn, priceImpactBps: 0n, sources: ['keeper'], twapFloorOut: amountIn * 2n });
    const p = await planBuyback(USDC, 5000n, live, h, offMarket, 0n);
    expect(p.status).toBe('skipped');
    expect(p.calldata).toBeNull();
    expect(p.reasons.join(' ')).toMatch(/TWAP floor/);
    const noFloor = async (_a: Hex, amountIn: bigint) => ({ adapter: ADAPTER, quotedOut: amountIn * 2n, priceImpactBps: 0n, sources: [], twapFloorOut: null });
    expect((await planBuyback(USDC, 5000n, live, h, noFloor, 0n)).status).toBe('skipped');
    // Quote clears the floor but quote - slippage does not: minOut is raised to the floor (seen on the 4663 fork), plus
    // headroom because the executor recomputes the floor when it executes (RT6-E-03).
    const tight = async (_a: Hex, amountIn: bigint) => ({ adapter: ADAPTER, quotedOut: amountIn * 1000n, priceImpactBps: 0n, sources: [], twapFloorOut: amountIn * 995n });
    const t = await planBuyback(USDC, 5000n, live, h, tight, 0n);
    expect(t.status).toBe('proposed');
    expect(t.quote!.minOut).toBe((t.quote!.amountIn * 995n * (10_000n + TWAP_FLOOR_HEADROOM_BPS) + 9_999n) / 10_000n);
    expect(t.quote!.minOut > t.quote!.amountIn * 995n).toBe(true);
    expect(t.quote!.minOut <= t.quote!.quotedOut).toBe(true);
  });
});

describe('config gate', () => {
  it('runs live 4663 by default (policy approved, official $OMEGA), pauses when gated, refuses a chain without $OMEGA', () => {
    const live = settlementConfigFromEnv(loadSettlementEnv({ SETTLEMENT_CHAIN_ID: '4663' }));
    expect(live.omegaToken).toBe('0xb08efb3599b2fab3df19cef1009524fd168a8fa4');
    expect(() => settlementConfigFromEnv(loadSettlementEnv({ SETTLEMENT_CHAIN_ID: '4663', SETTLEMENT_LIVE_GATED: 'true' }))).toThrow(GatedError);
    expect(() => settlementConfigFromEnv(loadSettlementEnv({ SETTLEMENT_CHAIN_ID: '31337', SETTLEMENT_LOCKER_ADDRESS: LOCKER, SETTLEMENT_DISTRIBUTOR: DIST }))).toThrow(/no \$OMEGA token/);
    const c = settlementConfigFromEnv(loadSettlementEnv({ SETTLEMENT_CHAIN_ID: '31337', SETTLEMENT_LOCKER_ADDRESS: LOCKER, SETTLEMENT_DISTRIBUTOR: DIST, SETTLEMENT_OMEGA_TOKEN: OMEGA }));
    expect(c.epochOrigin).toBe(345_600n);
  });
});

describe('committed Merkle vectors (cross-checked with cast at generation)', () => {
  it('TS reproduces every leaf, proof and root', async () => {
    const { readFileSync } = await import('node:fs');
    const doc = JSON.parse(readFileSync(new URL('../test-vectors/merkle.json', import.meta.url), 'utf8')) as {
      cases: { chainId: string; distributor: Hex; epoch: string; root: Hex; leaves: { account: Hex; asset: Hex; amount: string; leaf: Hex; proof: Hex[] }[] }[];
    };
    expect(doc.cases.length).toBeGreaterThan(0);
    for (const c of doc.cases) {
      const leaves = c.leaves.map((l) => leafHash({ chainId: BigInt(c.chainId), distributor: c.distributor, epoch: BigInt(c.epoch), account: l.account, asset: l.asset, amount: BigInt(l.amount) }));
      expect(leaves).toEqual(c.leaves.map((l) => l.leaf));
      const t = buildTree(leaves);
      expect(t.root).toBe(c.root);
      for (const l of c.leaves) {
        expect(getProof(t, l.leaf)).toEqual(l.proof);
        expect(verifyProof(l.proof, c.root, l.leaf)).toBe(true);
      }
    }
  });
});
