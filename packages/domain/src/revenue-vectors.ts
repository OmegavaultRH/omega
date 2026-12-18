/**
 * Deterministic revenue-split vectors shared with the contracts track
 * (packages/domain/test-vectors/revenue-split.json). Regenerate with:
 *   node --experimental-strip-types packages/domain/scripts/gen-revenue-vectors.ts
 */
import { splitRevenue, ZERO_CARRY, type RevenueCarry } from './revenue.ts';

export interface RevenueVectorStep {
  receipt: string;
  hoodlock: string;
  lockers: string;
  team: string;
  /** Unallocated dust held after this step (RevenueRouter.dust(asset)). */
  dust: string;
  cumulative: string;
  toHoodlock: string;
  toLockers: string;
  toTeam: string;
}

export interface RevenueVectorCase {
  name: string;
  steps: RevenueVectorStep[];
}

export const REVENUE_VECTOR_INPUTS: readonly { name: string; receipts: readonly bigint[] }[] = [
  { name: 'ones_x3', receipts: [1n, 1n, 1n] },
  { name: 'ones_x10', receipts: Array.from({ length: 10 }, () => 1n) },
  { name: 'nine_then_one', receipts: [9n, 1n] },
  { name: 'exact_10000', receipts: [10_000n] },
  { name: 'mixed_small', receipts: [3n, 7n, 11n, 13n, 17n, 19n, 23n] },
  { name: 'eth_fees', receipts: [5_000_000_000_000_000n, 5_000_000_000_000_001n, 1n, 333_333_333_333_333_333n] },
  { name: 'usdg_6dec', receipts: [1_234_567n, 89n, 999_999n, 1n, 2n] },
  { name: 'zero_receipt', receipts: [0n, 5n, 0n] },
  { name: 'large', receipts: [(1n << 200n) + 7n, (1n << 128n) - 1n] },
];

export function buildRevenueVectors(): { version: 1; policy: string; cases: RevenueVectorCase[] } {
  return {
    version: 1,
    policy:
      'cumulative floor per asset: bucket_i = floor(cumulative * bps_i / 10000) - alreadyAllocated_i; bps 4000/5000/1000; dust = cumulative - sum(floors), held and carried. Mirrors RevenueRouter.sol.',
    cases: REVENUE_VECTOR_INPUTS.map(({ name, receipts }) => {
      let carry: RevenueCarry = ZERO_CARRY;
      const steps = receipts.map((r) => {
        const s = splitRevenue(r, carry);
        carry = s.carry;
        return {
          receipt: r.toString(),
          hoodlock: s.hoodlock.toString(),
          lockers: s.lockers.toString(),
          team: s.team.toString(),
          dust: s.dust.toString(),
          cumulative: s.carry.cumulative.toString(),
          toHoodlock: s.carry.toHoodlock.toString(),
          toLockers: s.carry.toLockers.toString(),
          toTeam: s.carry.toTeam.toString(),
        };
      });
      return { name, steps };
    }),
  };
}
