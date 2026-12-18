/**
 * Platform-earnings split (brief §02): HoodLock 40% / eligible lockers 50% / team 10%,
 * basis points 4000 / 5000 / 1000.
 *
 * Dust policy — mirrors contracts/src/economics/RevenueRouter.sol exactly ("cumulative floor"):
 *   For each (chain, asset) keep a ledger { cumulative, toHoodlock, toLockers, toTeam }.
 *   On a new receipt r:   C' = cumulative + r
 *     hoodlock = floor(C' * 4000 / 10000) - toHoodlock
 *     lockers  = floor(C' * 5000 / 10000) - toLockers
 *     team     = floor(C' * 1000 / 10000) - toTeam
 *     dust     = C' - floor(C'*4000/1e4) - floor(C'*5000/1e4) - floor(C'*1000/1e4)   ∈ {0,1,2}
 *   Dust is held, attributed to no bucket, and is carried automatically into the next split of the same
 *   asset. Lifetime totals per bucket are always exactly floor(C * bps / 10000): no systematic leakage to any
 *   recipient, never double-allocated, never converted across assets.
 * Conservation per receipt: hoodlock + lockers + team + dust == r + previousDust (== `total`).
 */

export const BPS_DENOMINATOR = 10_000n;
export const HOODLOCK_BPS = 4_000n;
export const LOCKERS_BPS = 5_000n;
export const TEAM_BPS = 1_000n;

export class RevenueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevenueError';
  }
}

/** Pure split of a (cumulative) amount, identical to RevenueRouter.splitOf. */
export function splitOf(amount: bigint): { hoodlock: bigint; lockers: bigint; team: bigint; dust: bigint } {
  if (amount < 0n) throw new RevenueError('amount must be non-negative');
  const hoodlock = (amount * HOODLOCK_BPS) / BPS_DENOMINATOR;
  const lockers = (amount * LOCKERS_BPS) / BPS_DENOMINATOR;
  const team = (amount * TEAM_BPS) / BPS_DENOMINATOR;
  return { hoodlock, lockers, team, dust: amount - hoodlock - lockers - team };
}

/** Per-asset carry state (RevenueRouter.Ledger). */
export interface RevenueCarry {
  cumulative: bigint;
  toHoodlock: bigint;
  toLockers: bigint;
  toTeam: bigint;
}

export const ZERO_CARRY: RevenueCarry = Object.freeze({ cumulative: 0n, toHoodlock: 0n, toLockers: 0n, toTeam: 0n });

export interface RevenueSplit {
  hoodlock: bigint;
  lockers: bigint;
  team: bigint;
  /** Unallocated remainder held after this receipt (0..2); carried into the next receipt. */
  dust: bigint;
  /** receipt + dust carried in. Equals hoodlock + lockers + team + dust. */
  total: bigint;
  /** Carry state to persist for the next receipt of the same asset. */
  carry: RevenueCarry;
}

export function carryDust(c: RevenueCarry): bigint {
  return c.cumulative - c.toHoodlock - c.toLockers - c.toTeam;
}

function assertCarry(c: RevenueCarry): void {
  const t = splitOf(c.cumulative);
  if (c.toHoodlock !== t.hoodlock || c.toLockers !== t.lockers || c.toTeam !== t.team) {
    throw new RevenueError('carry state is inconsistent with its cumulative total');
  }
}

/**
 * Split one receipt. With no carry (first receipt of an asset) this is just `splitOf(raw)`.
 * Pass the returned `carry` into the next call for the same asset.
 */
export function splitRevenue(raw: bigint, carry: RevenueCarry = ZERO_CARRY): RevenueSplit {
  if (raw < 0n) throw new RevenueError('receipt must be non-negative');
  assertCarry(carry);
  const cumulative = carry.cumulative + raw;
  const t = splitOf(cumulative);
  const hoodlock = t.hoodlock - carry.toHoodlock;
  const lockers = t.lockers - carry.toLockers;
  const team = t.team - carry.toTeam;
  return {
    hoodlock,
    lockers,
    team,
    dust: t.dust,
    total: raw + carryDust(carry),
    carry: { cumulative, toHoodlock: t.hoodlock, toLockers: t.lockers, toTeam: t.team },
  };
}

/** Per-asset carry ledger keyed by asset id (`<chainId>:<address>`). Accounting is never cross-asset. */
export type DustLedger = Readonly<Record<string, RevenueCarry>>;

export function splitWithLedger(ledger: DustLedger, assetId: string, raw: bigint): { split: RevenueSplit; ledger: DustLedger } {
  const split = splitRevenue(raw, ledger[assetId] ?? ZERO_CARRY);
  return { split, ledger: { ...ledger, [assetId]: split.carry } };
}

/** Totals across a sequence of receipts of one asset. */
export function splitSequence(receipts: readonly bigint[], initial: RevenueCarry = ZERO_CARRY) {
  let carry = initial;
  let hoodlock = 0n;
  let lockers = 0n;
  let team = 0n;
  let received = 0n;
  for (const r of receipts) {
    const s = splitRevenue(r, carry);
    hoodlock += s.hoodlock;
    lockers += s.lockers;
    team += s.team;
    received += r;
    carry = s.carry;
  }
  return { hoodlock, lockers, team, dust: carryDust(carry), received, carry };
}
