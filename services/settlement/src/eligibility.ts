/**
 * Time-weighted eligibility from indexed HoodLock events (docs/reward-policy.md).
 *
 *   weight(account, epoch) = Σ_locks amount × seconds the lock was eligible AND owned by `account`,
 *                            clipped to [epochStart, epochEnd)
 *
 * A lock is eligible while: token == configured $OMEGA address (item: only $OMEGA counts), not withdrawn, and
 * block time < unlockTime (item 5: past-unlock-but-not-withdrawn is ineligible). Ownership transfer moves weight
 * to the new owner from the transfer's block time (item 6). Extend is prospective: it changes unlockTime from
 * its block time on, so it changes nothing unless the old unlockTime would have been crossed (item 6a). Multiple
 * locks of one owner are summed. No minimum duration and no multipliers (items 3, 4) — both are configurable
 * hooks that default off. Events with timestamp ≥ epochEnd are ignored (item 7a).
 *
 * Inputs are the raw event list (block, logIndex order); the function is pure and deterministic.
 */
import type { Hex } from 'viem';

export interface LockEvent {
  name: 'Locked' | 'Withdrawn' | 'Extended' | 'LockOwnershipTransferred' | string;
  blockNumber: bigint;
  logIndex: number;
  timestamp: bigint;
  txHash: string;
  args: Record<string, unknown>;
}

export interface EligibilityPolicy {
  epochOrigin: bigint;
  epochLength: bigint;
  omegaToken: Hex;
  /** Item 3: seconds of remaining lock required to count (0 = none, proposed default). */
  minRemainingSeconds?: bigint;
}

export const DEFAULT_EPOCH_ORIGIN = 345_600n; // 1970-01-05T00:00:00Z (Monday) — PROPOSED DEFAULT, PENDING APPROVAL
export const DEFAULT_EPOCH_LENGTH = 604_800n; // 7 days — PROPOSED DEFAULT, PENDING APPROVAL

export function validateEpochConfig(origin: bigint, length: bigint): void {
  // Mirrors RewardDistributor constructor validation.
  if (length < 86_400n || length % 3600n !== 0n || origin % 3600n !== 0n) throw new Error(`invalid epoch config origin=${origin} length=${length}`);
}

export function epochAt(p: Pick<EligibilityPolicy, 'epochOrigin' | 'epochLength'>, t: bigint): bigint {
  return t < p.epochOrigin ? 0n : (t - p.epochOrigin) / p.epochLength;
}
export function epochStart(p: Pick<EligibilityPolicy, 'epochOrigin' | 'epochLength'>, e: bigint): bigint {
  return p.epochOrigin + e * p.epochLength;
}
export function epochEnd(p: Pick<EligibilityPolicy, 'epochOrigin' | 'epochLength'>, e: bigint): bigint {
  return epochStart(p, e) + p.epochLength;
}

interface LockState {
  id: string;
  owner: string;
  token: string;
  amount: bigint;
  unlockTime: bigint;
  withdrawn: boolean;
  since: bigint; // start of the current constant-state interval
}

export interface EligibilityResult {
  epoch: bigint;
  start: bigint;
  end: bigint;
  weights: Map<string, bigint>; // account (lowercase) → weight
  totalWeight: bigint;
  /** Lock ids (decimal) that contributed non-zero weight. */
  contributingLocks: string[];
  /** Lock ids seen (any token) up to epochEnd. */
  locksSeen: number;
  /** Events consumed (timestamp < epochEnd). */
  eventsConsumed: number;
  /** Events referencing a lock id with no prior Locked event (data gap) — must be 0 for a valid snapshot. */
  orphanEvents: number;
}

const s = (v: unknown) => String(v).toLowerCase();
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function sortEvents<T extends { blockNumber: bigint; logIndex: number }>(events: readonly T[]): T[] {
  return [...events].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

export function computeEligibility(events: readonly LockEvent[], policy: EligibilityPolicy, epoch: bigint): EligibilityResult {
  validateEpochConfig(policy.epochOrigin, policy.epochLength);
  const start = epochStart(policy, epoch);
  const end = epochEnd(policy, epoch);
  const token = policy.omegaToken.toLowerCase();
  const minRemaining = policy.minRemainingSeconds ?? 0n;
  const locks = new Map<string, LockState>();
  const weights = new Map<string, bigint>();
  const contributing = new Set<string>();
  let consumed = 0;
  let orphans = 0;

  // Close the interval [l.since, t) for lock l at its current state.
  const accrue = (l: LockState, t: bigint) => {
    if (l.withdrawn || l.token !== token || l.amount === 0n) return;
    // Eligible only while time < unlockTime − minRemaining (minRemaining = 0 by default: strictly before unlockTime).
    const eligibleUntil = min(t, l.unlockTime - minRemaining);
    const a = max(l.since, start);
    const b = min(eligibleUntil, end);
    if (b <= a) return;
    const w = l.amount * (b - a);
    weights.set(l.owner, (weights.get(l.owner) ?? 0n) + w);
    contributing.add(l.id);
  };

  for (const e of sortEvents(events)) {
    if (e.timestamp >= end) break;
    consumed++;
    const id = String(e.args.id);
    if (e.name === 'Locked') {
      locks.set(id, { id, owner: s(e.args.owner), token: s(e.args.token), amount: BigInt(String(e.args.amount)), unlockTime: BigInt(String(e.args.unlockTime)), withdrawn: false, since: e.timestamp });
      continue;
    }
    const l = locks.get(id);
    if (!l) {
      if (['Withdrawn', 'Extended', 'LockOwnershipTransferred'].includes(e.name)) orphans++;
      continue;
    }
    accrue(l, e.timestamp);
    l.since = e.timestamp;
    switch (e.name) {
      case 'Withdrawn':
        l.withdrawn = true;
        break;
      case 'Extended':
        l.unlockTime = BigInt(String(e.args.newUnlockTime));
        break;
      case 'LockOwnershipTransferred':
        l.owner = s(e.args.to);
        break;
    }
  }
  for (const l of locks.values()) accrue(l, end);

  // Drop zero weights; deterministic order is applied by callers (sorted by account).
  for (const [k, v] of weights) if (v === 0n) weights.delete(k);
  let total = 0n;
  for (const v of weights.values()) total += v;
  return {
    epoch,
    start,
    end,
    weights,
    totalWeight: total,
    contributingLocks: [...contributing].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)),
    locksSeen: locks.size,
    eventsConsumed: consumed,
    orphanEvents: orphans,
  };
}
