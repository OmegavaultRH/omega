/**
 * Epoch settlement job over the indexed database. Idempotent: recomputing an epoch from the same indexed data
 * yields the same snapshotHash and the row is not duplicated. After a reorg rollback the indexer marks affected
 * snapshots `superseded`; recomputation produces a new row from canonical data.
 *
 * This job never signs or submits. `proposeRoot` is done by a separately held ROOT_PUBLISHER key after review;
 * live use is gated on approval of docs/reward-policy.md and the $OMEGA token address.
 */
import type { Hex } from 'viem';
import { queryEvents, sourceStatus, startJob, finishJob, redactError, tx, type Db } from '@omega/indexer';
import { computeSnapshot, canonicalJson, type Snapshot } from './snapshot.ts';
import { epochEnd, epochAt, type EligibilityPolicy, type LockEvent } from './eligibility.ts';

export interface SettlementConfig {
  chainId: number;
  locker: Hex;
  distributor: Hex;
  omegaToken: Hex;
  epochOrigin: bigint;
  epochLength: bigint;
  minRemainingSeconds?: bigint;
}

export function policyOf(c: SettlementConfig): EligibilityPolicy {
  return { epochOrigin: c.epochOrigin, epochLength: c.epochLength, omegaToken: c.omegaToken, ...(c.minRemainingSeconds !== undefined ? { minRemainingSeconds: c.minRemainingSeconds } : {}) };
}

export function loadLockEvents(db: Db, chainId: number, locker: Hex, toBlock?: bigint): LockEvent[] {
  return queryEvents(db, { chainId, contract: 'RobinhoodLocker', address: locker, names: ['Locked', 'Withdrawn', 'Extended', 'LockOwnershipTransferred'], ...(toBlock !== undefined ? { toBlock } : {}) }).map((e) => ({
    name: e.name,
    blockNumber: e.blockNumber,
    logIndex: e.logIndex,
    timestamp: e.blockTimestamp,
    txHash: e.txHash,
    args: e.args,
  }));
}

export function loadEpochFunding(db: Db, chainId: number, distributor: Hex, epoch: bigint, toBlock?: bigint): { asset: Hex; amount: bigint }[] {
  return queryEvents<{ epoch: string; asset: string; amount: string }>(db, { chainId, contract: 'RewardDistributor', address: distributor, names: ['EpochFunded'], ...(toBlock !== undefined ? { toBlock } : {}) })
    .filter((e) => BigInt(e.args.epoch) === epoch)
    .map((e) => ({ asset: e.args.asset as Hex, amount: BigInt(e.args.amount) }));
}

/** The indexed range usable for an epoch: the lowest checkpoint over the locker and distributor sources. */
export function indexedRange(db: Db, c: SettlementConfig): { fromBlock: bigint; toBlock: bigint; toBlockHash: string; toBlockTimestamp: bigint } | null {
  const srcs = sourceStatus(db).filter((s) => s.chainId === c.chainId && (s.address === c.locker.toLowerCase() || s.address === c.distributor.toLowerCase()));
  if (srcs.length === 0) return null;
  const cp = srcs.reduce((m, s) => (s.checkpointBlock < m.checkpointBlock ? s : m));
  const from = srcs.reduce((m, s) => (s.startBlock < m ? s.startBlock : m), srcs[0]!.startBlock);
  const b = db.prepare('SELECT hash, timestamp FROM blocks WHERE chain_id = ? AND number = ?').get(c.chainId, Number(cp.checkpointBlock)) as { hash: string; timestamp: number } | undefined;
  if (!b) return null;
  return { fromBlock: from, toBlock: cp.checkpointBlock, toBlockHash: b.hash, toBlockTimestamp: BigInt(b.timestamp) };
}

export type EpochJobResult =
  | { status: 'computed' | 'unchanged'; epoch: bigint; snapshot: Snapshot }
  | { status: 'not_final'; epoch: bigint; reason: string };

export function computeEpoch(db: Db, c: SettlementConfig, epoch: bigint, opts: { codeVersion?: string } = {}): EpochJobResult {
  const range = indexedRange(db, c);
  const end = epochEnd(c, epoch);
  if (!range) return { status: 'not_final', epoch, reason: 'locker/distributor not indexed' };
  if (range.toBlockTimestamp < end) return { status: 'not_final', epoch, reason: `indexed finalized data reaches t=${range.toBlockTimestamp}, epoch ends ${end}` };
  const snap = computeSnapshot({
    chainId: c.chainId,
    distributor: c.distributor,
    locker: c.locker,
    epoch,
    policy: policyOf(c),
    lockEvents: loadLockEvents(db, c.chainId, c.locker, range.toBlock),
    funding: loadEpochFunding(db, c.chainId, c.distributor, epoch, range.toBlock),
    blockRange: range,
    ...(opts.codeVersion ? { codeVersion: opts.codeVersion } : {}),
  });
  // NOTE: the block range is part of the bundle, so a later indexer checkpoint changes the snapshotHash even when
  // weights are identical. Persist the first computation per (root, weights); recompute only after supersession.
  const existing = latestSnapshot(db, c.chainId, c.distributor, epoch);
  if (existing && existing.root === snap.root && canonicalJson(existing.weights) === canonicalJson(snap.weights) && canonicalJson(existing.allocations) === canonicalJson(snap.allocations)) {
    return { status: 'unchanged', epoch, snapshot: existing };
  }
  tx(db, () => {
    db.prepare(`UPDATE epoch_snapshots SET status = 'superseded' WHERE chain_id = ? AND distributor = ? AND epoch = ? AND status = 'computed'`).run(c.chainId, c.distributor.toLowerCase(), Number(epoch));
    db.prepare(
      `INSERT OR REPLACE INTO epoch_snapshots (chain_id, distributor, epoch, status, root, snapshot_hash, total_weight, from_block, to_block, to_block_hash, code_version, bundle, computed_at)
       VALUES (?, ?, ?, 'computed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      c.chainId,
      c.distributor.toLowerCase(),
      Number(epoch),
      snap.root,
      snap.snapshotHash,
      snap.totalWeight.toString(),
      Number(range.fromBlock),
      Number(range.toBlock),
      range.toBlockHash,
      snap.codeVersion,
      canonicalJson(snap),
      new Date().toISOString(),
    );
  });
  return { status: 'computed', epoch, snapshot: snap };
}

export function parseSnapshot(json: string): Snapshot {
  // Bigints were serialized as strings; revive the numeric fields used by consumers.
  const o = JSON.parse(json) as Record<string, unknown> & Snapshot;
  const big = (v: unknown) => BigInt(v as string);
  return {
    ...o,
    epoch: big(o.epoch),
    epochStart: big(o.epochStart),
    epochEnd: big(o.epochEnd),
    totalWeight: big(o.totalWeight),
    weights: o.weights.map((w) => ({ account: w.account, weight: big(w.weight) })),
    allocations: o.allocations.map((a) => ({ ...a, funding: big(a.funding), distributed: big(a.distributed), dust: big(a.dust) })),
    leaves: o.leaves.map((l) => ({ ...l, amount: big(l.amount) })),
    proposal: { ...o.proposal, totalEligibleWeight: big(o.proposal.totalEligibleWeight) },
  };
}

export function latestSnapshot(db: Db, chainId: number, distributor: Hex, epoch: bigint): Snapshot | null {
  const r = db
    .prepare(`SELECT bundle FROM epoch_snapshots WHERE chain_id = ? AND distributor = ? AND epoch = ? AND status != 'superseded' ORDER BY computed_at DESC LIMIT 1`)
    .get(chainId, distributor.toLowerCase(), Number(epoch)) as { bundle: string } | undefined;
  return r ? parseSnapshot(r.bundle) : null;
}

export interface EpochRow {
  chainId: number;
  distributor: string;
  epoch: number;
  status: string;
  root: string;
  snapshotHash: string;
  totalWeight: string;
  fromBlock: number;
  toBlock: number;
  toBlockHash: string;
  codeVersion: string;
  computedAt: string;
}

export function listSnapshots(db: Db, opts: { chainId?: number; includeSuperseded?: boolean } = {}): EpochRow[] {
  const where: string[] = [];
  const p: (string | number)[] = [];
  if (opts.chainId !== undefined) (where.push('chain_id = ?'), p.push(opts.chainId));
  if (!opts.includeSuperseded) where.push(`status != 'superseded'`);
  const rows = db
    .prepare(`SELECT chain_id, distributor, epoch, status, root, snapshot_hash, total_weight, from_block, to_block, to_block_hash, code_version, computed_at FROM epoch_snapshots ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY epoch DESC, computed_at DESC`)
    .all(...p) as Record<string, string | number>[];
  return rows.map((r) => ({
    chainId: Number(r.chain_id),
    distributor: String(r.distributor),
    epoch: Number(r.epoch),
    status: String(r.status),
    root: String(r.root),
    snapshotHash: String(r.snapshot_hash),
    totalWeight: String(r.total_weight),
    fromBlock: Number(r.from_block),
    toBlock: Number(r.to_block),
    toBlockHash: String(r.to_block_hash),
    codeVersion: String(r.code_version),
    computedAt: String(r.computed_at),
  }));
}

/** Compute every closed epoch from `firstEpoch` up to the last epoch final in indexed data. */
export function runEpochJob(db: Db, c: SettlementConfig, firstEpoch: bigint): EpochJobResult[] {
  const job = startJob(db, `settlement:epochs:${c.chainId}`);
  try {
    const range = indexedRange(db, c);
    const out: EpochJobResult[] = [];
    if (range) {
      const lastClosed = epochAt(c, range.toBlockTimestamp) - 1n;
      for (let e = firstEpoch; e <= lastClosed; e++) out.push(computeEpoch(db, c, e));
    }
    finishJob(db, job, 'ok', out.map((r) => ({ epoch: r.epoch, status: r.status, ...(r.status !== 'not_final' ? { root: r.snapshot.root } : {}) })));
    return out;
  } catch (e) {
    finishJob(db, job, 'error', undefined, redactError(e));
    throw e;
  }
}
