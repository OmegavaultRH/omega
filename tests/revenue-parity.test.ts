// Parity: @omega/domain must reproduce RevenueRouter.sol's split exactly, using the vector file the
// economics track generated (independent Python implementation, consumed by Foundry as well).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { splitWithLedger, type DustLedger } from '../packages/domain/src/index.ts';

const vectors = JSON.parse(readFileSync(new URL('../contracts/test/economics/vectors/revenue-split.json', import.meta.url), 'utf8'));

describe('revenue split parity with RevenueRouter.sol', () => {
  for (const c of vectors.cases) {
    it(c.name, () => {
      let ledger: DustLedger = {};
      const totals: Record<string, { b: bigint; r: bigint; t: bigint }> = {};
      c.amounts.forEach((amt: string, i: number) => {
        const asset = c.assets[i];
        const res = splitWithLedger(ledger, asset, BigInt(amt));
        ledger = res.ledger;
        const s = res.split;
        expect(s.hoodlock, `deltaBuyback step ${i}`).toBe(BigInt(c.deltaBuyback[i]));
        expect(s.lockers, `deltaRewards step ${i}`).toBe(BigInt(c.deltaRewards[i]));
        expect(s.team, `deltaTeam step ${i}`).toBe(BigInt(c.deltaTeam[i]));
        const t = (totals[asset] ??= { b: 0n, r: 0n, t: 0n });
        t.b += s.hoodlock; t.r += s.lockers; t.t += s.team;
        expect(t.b).toBe(BigInt(c.buyback[i]));
        expect(t.r).toBe(BigInt(c.rewards[i]));
        expect(t.t).toBe(BigInt(c.team[i]));
        expect(BigInt(c.cumulative[i]) - t.b - t.r - t.t).toBe(BigInt(c.dust[i]));
      });
    });
  }
});
