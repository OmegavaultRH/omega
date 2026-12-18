import { describe, expect, it } from 'vitest';
import { carryDust, splitOf, splitRevenue, splitSequence, splitWithLedger, ZERO_CARRY, type DustLedger } from './revenue.ts';
import { UINT256_MAX } from './amount.ts';

function randBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}
function randBig(maxBytes: number): bigint {
  const n = 1 + ((randBytes(1)[0] ?? 0) % maxBytes);
  return BigInt('0x' + Array.from(randBytes(n), (x) => x.toString(16).padStart(2, '0')).join(''));
}

/** Exact floor relation without floats: x == floor(total*bps/1e4) */
const isFloorShare = (x: bigint, total: bigint, bps: bigint) => x * 10_000n <= total * bps && (x + 1n) * 10_000n > total * bps;

describe('splitOf (mirror of RevenueRouter.splitOf)', () => {
  it('known values', () => {
    expect(splitOf(10_000n)).toEqual({ hoodlock: 4_000n, lockers: 5_000n, team: 1_000n, dust: 0n });
    expect(splitOf(1n)).toEqual({ hoodlock: 0n, lockers: 0n, team: 0n, dust: 1n });
    expect(splitOf(9n)).toEqual({ hoodlock: 3n, lockers: 4n, team: 0n, dust: 2n });
    expect(splitOf(0n)).toEqual({ hoodlock: 0n, lockers: 0n, team: 0n, dust: 0n });
  });
  it('property: enumerated 0..30000', () => {
    for (let a = 0n; a <= 30_000n; a++) {
      const s = splitOf(a);
      expect(s.hoodlock + s.lockers + s.team + s.dust).toBe(a);
      expect(s.dust >= 0n && s.dust <= 2n).toBe(true);
      expect(isFloorShare(s.hoodlock, a, 4_000n) && isFloorShare(s.lockers, a, 5_000n) && isFloorShare(s.team, a, 1_000n)).toBe(true);
    }
  });
  it('property: random bigints up to uint256 (no overflow concerns in bigint; contract overflows above max/10000)', () => {
    for (let i = 0; i < 5_000; i++) {
      const a = randBig(32);
      const s = splitOf(a);
      expect(s.hoodlock + s.lockers + s.team + s.dust).toBe(a);
      expect(s.dust <= 2n).toBe(true);
      expect(isFloorShare(s.hoodlock, a, 4_000n)).toBe(true);
    }
    expect(splitOf(UINT256_MAX / 10_000n).dust <= 2n).toBe(true);
  });
});

describe('splitRevenue with carry', () => {
  it('rejects negative and inconsistent carry', () => {
    expect(() => splitRevenue(-1n)).toThrow();
    expect(() => splitRevenue(1n, { cumulative: 10n, toHoodlock: 5n, toLockers: 5n, toTeam: 0n })).toThrow();
  });
  it('carried dust is released later', () => {
    const a = splitRevenue(9n);
    expect([a.hoodlock, a.lockers, a.team, a.dust]).toEqual([3n, 4n, 0n, 2n]);
    const b = splitRevenue(1n, a.carry);
    // cumulative 10 → 4/5/1; this receipt gets the increase
    expect([b.hoodlock, b.lockers, b.team, b.dust, b.total]).toEqual([1n, 1n, 1n, 0n, 3n]);
  });
  it('property: per-receipt conservation and lifetime exactness over random sequences', () => {
    for (let trial = 0; trial < 300; trial++) {
      let carry = ZERO_CARRY;
      let sumH = 0n, sumL = 0n, sumT = 0n, sumR = 0n;
      const n = 1 + (trial % 40);
      for (let i = 0; i < n; i++) {
        const r = trial % 3 === 0 ? randBig(1) % 7n : randBig(12);
        const prevDust = carryDust(carry);
        const s = splitRevenue(r, carry);
        expect(s.hoodlock + s.lockers + s.team + s.dust).toBe(r + prevDust);
        expect(s.total).toBe(r + prevDust);
        expect(s.hoodlock >= 0n && s.lockers >= 0n && s.team >= 0n).toBe(true);
        sumH += s.hoodlock; sumL += s.lockers; sumT += s.team; sumR += r;
        carry = s.carry;
      }
      // lifetime totals exactly floor(C*bps/1e4): no leakage to any recipient
      expect(isFloorShare(sumH, sumR, 4_000n) && isFloorShare(sumL, sumR, 5_000n) && isFloorShare(sumT, sumR, 1_000n)).toBe(true);
      expect(sumH + sumL + sumT + carryDust(carry)).toBe(sumR);
    }
  });
  it('10,000 one-wei receipts allocate exactly 4000/5000/1000', () => {
    const seq = splitSequence(Array.from({ length: 10_000 }, () => 1n));
    expect([seq.hoodlock, seq.lockers, seq.team, seq.dust]).toEqual([4_000n, 5_000n, 1_000n, 0n]);
  });
  it('ledger is per asset', () => {
    let ledger: DustLedger = {};
    ({ ledger } = splitWithLedger(ledger, '4663:a', 9n));
    ({ ledger } = splitWithLedger(ledger, '4663:b', 1n));
    expect(carryDust(ledger['4663:a']!)).toBe(2n);
    expect(carryDust(ledger['4663:b']!)).toBe(1n);
    const r = splitWithLedger(ledger, '4663:a', 1n);
    expect(r.split.total).toBe(3n);
    expect(r.ledger['4663:b']).toEqual(ledger['4663:b']);
  });
});

describe('shared vector file parity (packages/domain/test-vectors/revenue-split.json)', async () => {
  const { readFileSync } = await import('node:fs');
  const { buildRevenueVectors } = await import('./revenue-vectors.ts');
  const file = JSON.parse(readFileSync(new URL('../test-vectors/revenue-split.json', import.meta.url), 'utf8'));
  it('file matches the implementation (regenerate if policy changes)', () => {
    expect(file).toEqual(JSON.parse(JSON.stringify(buildRevenueVectors())));
  });
  it('receipts 1,1,1 give lifetime 1/1/0 like RevenueRouter', () => {
    const c = file.cases.find((x: { name: string }) => x.name === 'ones_x3');
    const last = c.steps[c.steps.length - 1];
    expect([last.toHoodlock, last.toLockers, last.toTeam, last.dust]).toEqual(['1', '1', '0', '1']);
  });
  it('every step is a cumulative floor', () => {
    for (const c of file.cases) for (const s of c.steps) {
      const C = BigInt(s.cumulative);
      expect(BigInt(s.toHoodlock)).toBe((C * 4000n) / 10000n);
      expect(BigInt(s.toLockers)).toBe((C * 5000n) / 10000n);
      expect(BigInt(s.toTeam)).toBe((C * 1000n) / 10000n);
      expect(BigInt(s.toHoodlock) + BigInt(s.toLockers) + BigInt(s.toTeam) + BigInt(s.dust)).toBe(C);
    }
  });
});
