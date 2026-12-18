/**
 * Reproducible epoch snapshot bundle (reward-policy item 16). Everything needed to recompute the root is in the
 * bundle: policy parameters, block range + hashes, every HoodLock event consumed, per-account weights, per-asset
 * funding (from EpochFunded), allocations, every leaf + proof, the root, and the code version hash.
 *
 * `snapshotHash` = keccak256(canonicalJson(bundle without snapshotHash and without computedAt)). Canonical JSON:
 * object keys sorted, bigints as decimal strings, addresses lowercase. Same inputs → byte-identical bundle.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, toHex, type Hex } from 'viem';
import { computeEligibility, sortEvents, type EligibilityPolicy, type LockEvent } from './eligibility.ts';
import { allocate } from './allocation.ts';
import { buildTree, getProof, leafHash, ZERO_ROOT } from './merkle.ts';

export const SNAPSHOT_FORMAT = 'omega-epoch-snapshot/1' as const;

export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('non-integer number in canonical JSON');
    return String(v);
  }
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  throw new Error(`unsupported value in canonical JSON: ${typeof v}`);
}

let cachedCodeVersion: string | undefined;
/** sha256 over the settlement source files (non-test), sorted by name. */
export function codeVersion(): string {
  if (cachedCodeVersion) return cachedCodeVersion;
  const dir = dirname(fileURLToPath(import.meta.url));
  const h = createHash('sha256');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).sort()) {
    h.update(f);
    h.update(readFileSync(join(dir, f)));
  }
  cachedCodeVersion = `sha256:${h.digest('hex')}`;
  return cachedCodeVersion;
}

export interface SnapshotInputs {
  chainId: number;
  distributor: Hex;
  locker: Hex;
  epoch: bigint;
  policy: EligibilityPolicy;
  lockEvents: readonly LockEvent[];
  funding: readonly { asset: Hex; amount: bigint }[];
  blockRange: { fromBlock: bigint; toBlock: bigint; toBlockHash: string; toBlockTimestamp: bigint };
  codeVersion?: string;
}

export interface LeafOut {
  account: Hex;
  asset: Hex;
  amount: bigint;
  leaf: Hex;
  proof: Hex[];
}

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  chainId: number;
  distributor: Hex;
  epoch: bigint;
  epochStart: bigint;
  epochEnd: bigint;
  codeVersion: string;
  policy: { epochOrigin: bigint; epochLength: bigint; omegaToken: Hex; locker: Hex; minRemainingSeconds: bigint; pastUnlockEligible: false; multipliers: 'none'; rounding: 'floor; remainder stays in epoch' };
  input: {
    blockRange: SnapshotInputs['blockRange'];
    lockIdsContributing: string[];
    locksSeen: number;
    events: { blockNumber: bigint; logIndex: number; txHash: string; timestamp: bigint; name: string; args: Record<string, unknown> }[];
  };
  weights: { account: Hex; weight: bigint }[];
  totalWeight: bigint;
  allocations: { asset: Hex; funding: bigint; distributed: bigint; dust: bigint; retainedZeroEligible: boolean }[];
  leaves: LeafOut[];
  root: Hex;
  /** Values to pass to RewardDistributor.proposeRoot. */
  proposal: { root: Hex; totalEligibleWeight: bigint; snapshotHash: Hex; proposable: boolean; note: string };
  snapshotHash: Hex;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export function computeSnapshot(i: SnapshotInputs): Snapshot {
  const elig = computeEligibility(i.lockEvents, i.policy, i.epoch);
  if (elig.orphanEvents > 0) throw new SnapshotError(`${elig.orphanEvents} lock events reference unknown lock ids (indexing gap)`);
  if (i.blockRange.toBlockTimestamp < elig.end) throw new SnapshotError(`indexed range ends at t=${i.blockRange.toBlockTimestamp} < epochEnd ${elig.end}: epoch not final in indexed data`);
  const chainId = BigInt(i.chainId);
  const distributor = i.distributor.toLowerCase() as Hex;
  const leaves: LeafOut[] = [];
  const allocations: Snapshot['allocations'] = [];
  const fundingByAsset = new Map<string, bigint>();
  for (const f of i.funding) fundingByAsset.set(f.asset.toLowerCase(), (fundingByAsset.get(f.asset.toLowerCase()) ?? 0n) + f.amount);
  for (const asset of [...fundingByAsset.keys()].sort()) {
    const a = allocate(asset, fundingByAsset.get(asset)!, elig.weights);
    allocations.push({ asset: asset as Hex, funding: a.funding, distributed: a.distributed, dust: a.dust, retainedZeroEligible: a.retained });
    for (const s of a.shares) {
      const leaf = leafHash({ chainId, distributor, epoch: i.epoch, account: s.account as Hex, asset: asset as Hex, amount: s.amount });
      leaves.push({ account: s.account as Hex, asset: asset as Hex, amount: s.amount, leaf, proof: [] });
    }
  }
  const tree = buildTree(leaves.map((l) => l.leaf));
  for (const l of leaves) l.proof = getProof(tree, l.leaf);
  leaves.sort((a, b) => (a.account === b.account ? (a.asset < b.asset ? -1 : 1) : a.account < b.account ? -1 : 1));

  const proposable = leaves.length > 0 || elig.totalWeight === 0n;
  const note =
    elig.totalWeight === 0n
      ? 'zero eligible weight: propose root 0 / weight 0; funding is retained pending policy (retainZeroEligible), never sent to the team'
      : leaves.length === 0
        ? 'eligible weight > 0 but no claimable leaves (no funding or all shares round to 0): nothing to propose; funding stays in the epoch'
        : 'propose root with totalEligibleWeight';
  const lockEventsUsed = sortEvents(i.lockEvents).filter((e) => e.timestamp < elig.end);
  const bundle: Omit<Snapshot, 'snapshotHash'> = {
    format: SNAPSHOT_FORMAT,
    chainId: i.chainId,
    distributor,
    epoch: i.epoch,
    epochStart: elig.start,
    epochEnd: elig.end,
    codeVersion: i.codeVersion ?? codeVersion(),
    policy: {
      epochOrigin: i.policy.epochOrigin,
      epochLength: i.policy.epochLength,
      omegaToken: i.policy.omegaToken.toLowerCase() as Hex,
      locker: i.locker.toLowerCase() as Hex,
      minRemainingSeconds: i.policy.minRemainingSeconds ?? 0n,
      pastUnlockEligible: false,
      multipliers: 'none',
      rounding: 'floor; remainder stays in epoch',
    },
    input: {
      blockRange: i.blockRange,
      lockIdsContributing: elig.contributingLocks,
      locksSeen: elig.locksSeen,
      events: lockEventsUsed.map((e) => ({ blockNumber: e.blockNumber, logIndex: e.logIndex, txHash: e.txHash, timestamp: e.timestamp, name: e.name, args: e.args })),
    },
    weights: [...elig.weights.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([account, weight]) => ({ account: account as Hex, weight })),
    totalWeight: elig.totalWeight,
    allocations,
    leaves,
    root: tree.root,
    proposal: { root: tree.root, totalEligibleWeight: leaves.length > 0 ? elig.totalWeight : 0n, snapshotHash: ZERO_ROOT, proposable, note },
  };
  const proposalWeight = bundle.proposal.totalEligibleWeight;
  const hashable = { ...bundle, proposal: { ...bundle.proposal, snapshotHash: null } };
  const snapshotHash = keccak256(toHex(canonicalJson(hashable)));
  return { ...bundle, proposal: { root: tree.root, totalEligibleWeight: proposalWeight, snapshotHash, proposable, note }, snapshotHash };
}

/** Recompute and compare (anyone can run this against a published bundle). */
export function verifySnapshot(s: Snapshot): { ok: boolean; reason?: string } {
  const { snapshotHash, ...rest } = s;
  const hashable = { ...rest, proposal: { ...rest.proposal, snapshotHash: null } };
  if (keccak256(toHex(canonicalJson(hashable))) !== snapshotHash) return { ok: false, reason: 'snapshotHash mismatch' };
  return { ok: true };
}

export function snapshotToJson(s: Snapshot): string {
  return canonicalJson(s);
}
