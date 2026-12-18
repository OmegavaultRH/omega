import { describe, expect, it } from 'vitest';
import type { ReadClient } from './read.ts';
import { encodeV3Path, v3Leg, v4Leg, ponsCurveLeg } from './universalSwap.ts';
import { v4PoolId } from './tokenRouting.ts';
import {
  checkPoolTwap,
  checkRouteTwap,
  meanTickFromCumulatives,
  summarizeTwap,
  tickDeviationBps,
  tickToPrice,
  TWAP_WARN_BPS_MAJOR,
  TWAP_WARN_BPS_OTHER,
  TWAP_WINDOW_SECONDS,
  twapRowText,
  twapThresholdBps,
  twapWarningText,
  userDeviationBps,
  type TwapHopCheck,
} from './twap.ts';

const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const TOKEN = '0x7b1ea88c7d6d8cb524821fbc6a70eeb0592f8f53' as const;
const POOL = '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a' as const;

/** Fake read client: slot0 tick + observe cumulatives per pool, or a revert. */
function fakeRc(pools: Record<string, { tick: number; mean?: number; card?: number; revert?: string }>, factory: Record<string, string> = {}, v4: Record<string, number> = {}): ReadClient {
  return {
    chain: { id: 4663 },
    provider: 'test',
    client: {
      readContract: async ({ address, functionName, args }: { address: string; functionName: string; args?: unknown[] }) => {
        if (functionName === 'getPool') return factory[`${String(args![0]).toLowerCase()}:${String(args![1]).toLowerCase()}:${args![2]}`] ?? '0x0000000000000000000000000000000000000000';
        if (functionName === 'getSlot0') {
          const v = v4[String(args![0])];
          if (v === undefined) throw new Error('no v4 pool');
          return [1n, v, 0, 0];
        }
        if (functionName === 'liquidity') return BigInt(pools[address.toLowerCase()]?.card ?? 0) * 1000n;
        const p = pools[address.toLowerCase()];
        if (!p) throw new Error('no contract');
        if (functionName === 'slot0') return [1n, p.tick, 0, p.card ?? 100, p.card ?? 100, 0, true];
        if (functionName === 'observe') {
          if (p.revert) throw new Error(`execution reverted: ${p.revert}`);
          const w = BigInt((args![0] as number[])[0]!);
          const now = 1_000_000_000n;
          return [[now - BigInt(p.mean ?? p.tick) * w, now], []];
        }
        throw new Error(functionName);
      },
    },
  } as unknown as ReadClient;
}

describe('twap math', () => {
  it('mean tick rounds toward negative infinity like OracleLibrary', () => {
    expect(meanTickFromCumulatives(0n, 3600n, 1800)).toBe(2);
    expect(meanTickFromCumulatives(0n, 3601n, 1800)).toBe(2);
    expect(meanTickFromCumulatives(0n, -3600n, 1800)).toBe(-2);
    expect(meanTickFromCumulatives(0n, -3601n, 1800)).toBe(-3); // -2.0005 → -3
    expect(meanTickFromCumulatives(-3_012_148_388_736n + 367_098_000n, -3_012_148_388_736n, 1800)).toBe(-203_944);
    expect(() => meanTickFromCumulatives(0n, 1n, 0)).toThrow();
  });
  it('tick to price and deviation', () => {
    expect(tickToPrice(0)).toBe(1);
    expect(tickToPrice(10_000)).toBeCloseTo(2.71814, 4);
    expect(tickDeviationBps(100, 100)).toBe(0);
    expect(tickDeviationBps(200, 0)).toBe(202); // 1.0001^200 − 1 ≈ 2.02%
    expect(tickDeviationBps(0, 200)).toBe(-198);
  });
  it('user direction depends on which token is token0', () => {
    // WETH (0x0b…) < USDG (0x5f…): WETH → USDG is zeroForOne, a higher tick gives more USDG.
    expect(userDeviationBps(WETH, USDG, 300, 0)).toBeGreaterThan(0);
    expect(userDeviationBps(WETH, USDG, -300, 0)).toBeLessThan(0);
    expect(userDeviationBps(USDG, WETH, 300, 0)).toBeLessThan(0);
  });
  it('thresholds: 2% for WETH/USDG, 5% otherwise', () => {
    expect(twapThresholdBps(4663, WETH, USDG)).toBe(TWAP_WARN_BPS_MAJOR);
    expect(twapThresholdBps(4663, USDG.toUpperCase().replace('0X', '0x') as `0x${string}`, WETH)).toBe(200);
    expect(twapThresholdBps(4663, WETH, TOKEN)).toBe(TWAP_WARN_BPS_OTHER);
    expect(twapThresholdBps(1, WETH, USDG)).toBe(500);
  });
});

describe('checkPoolTwap', () => {
  const hop = { pool: POOL, tokenIn: WETH, tokenOut: USDG, fee: 500 } as const;
  it('ok when close to the average', async () => {
    const r = await checkPoolTwap(fakeRc({ [POOL]: { tick: -204_029, mean: -204_020 } }), hop);
    expect(r.status).toBe('ok');
    expect(r.deviationBps).toBe(9);
    expect(r.windowSeconds).toBe(TWAP_WINDOW_SECONDS);
  });
  it('warns against the user after a WETH → USDG push (tick falls)', async () => {
    const r = await checkPoolTwap(fakeRc({ [POOL]: { tick: -204_629, mean: -204_029 } }), hop);
    expect(r.status).toBe('warn');
    expect(r.againstUser).toBe(true);
    expect(r.deviationBps).toBeGreaterThan(500);
  });
  it('unavailable when observe reverts OLD', async () => {
    const r = await checkPoolTwap(fakeRc({ [POOL]: { tick: 5, card: 1, revert: 'OLD' } }), hop);
    expect(r.status).toBe('unavailable');
    expect(r.reason).toMatch(/history/);
  });
  it('unavailable when the pool cannot be read', async () => {
    const r = await checkPoolTwap(fakeRc({}), hop);
    expect(r.status).toBe('unavailable');
  });
});

describe('route + summary + wording', () => {
  const POOL2 = '0x1111111111111111111111111111111111111111';
  const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
  it('checks every v3 hop of a route and counts other steps', async () => {
    const rc = fakeRc({ [POOL]: { tick: 0, mean: 0 }, [POOL2]: { tick: 1000, mean: 0 } }, { [`${WETH}:${USDG}:500`]: POOL, [`${USDG}:${TOKEN}:3000`]: POOL2 });
    const legs = [v3Leg(ROUTER, [WETH, USDG, TOKEN], [500, 3000]), ponsCurveLeg(ROUTER, ROUTER, TOKEN, WETH)];
    const c = await checkRouteTwap(rc, legs);
    expect(c.hops).toHaveLength(2);
    expect(c.uncheckedSteps).toBe(1);
    expect(c.status).toBe('warn');
    expect(c.worst?.pool).toBe(POOL2);
    // USDG (0x5f) < TOKEN (0x7b): zeroForOne, a higher tick is better for the user → info, no confirm.
    expect(c.worst?.againstUser).toBe(false);
    expect(c.needsConfirm).toBe(false);
    expect(twapWarningText(c)?.tone).toBe('info');
    expect(encodeV3Path([WETH, USDG], [500]).length).toBe(2 + 2 * 43);
  });
  it('summary statuses and texts', () => {
    const base = { pool: POOL, tokenIn: WETH, tokenOut: USDG, fee: 500, thresholdBps: 200, windowSeconds: 1800 } as const;
    const ok: TwapHopCheck = { ...base, status: 'ok', deviationBps: 10, userDeviationBps: -10, againstUser: true };
    const bad: TwapHopCheck = { ...base, status: 'warn', deviationBps: 612, userDeviationBps: -612, againstUser: true };
    const na: TwapHopCheck = { ...base, status: 'unavailable', reason: 'The pool does not keep enough price history to compare with.' };
    expect(summarizeTwap([], 0).status).toBe('not_applicable');
    expect(twapWarningText(summarizeTwap([ok], 0))).toBeNull();
    expect(twapRowText(summarizeTwap([ok], 0))).toBe('0.1% worse for you than the 30-minute average');
    const w = summarizeTwap([ok, bad, na], 0);
    expect(w.status).toBe('warn');
    expect(w.needsConfirm).toBe(true);
    const t = twapWarningText(w)!;
    expect(t.tone).toBe('warn');
    expect(t.body).toContain('6.1% worse for you than its 30-minute average');
    expect(twapRowText(w)).toBe('Moved: 6.1% worse for you than the 30-minute average');
    const u = summarizeTwap([ok, na], 0);
    expect(u.status).toBe('unavailable');
    expect(twapWarningText(u)!.title).toBe('Couldn’t check the average price');
    expect(twapWarningText(summarizeTwap([ok], 2))!.body).toMatch(/2 steps/);
    for (const x of [t, twapWarningText(u)!]) expect(`${x.title} ${x.body}`).not.toMatch(/safe|protect|MEV|guarantee/i);
  });

  it('a v4 ETH/USDG step is compared with the deepest v3 WETH/USDG pool’s 30-minute average', async () => {
    const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as const;
    const key = { currency0: '0x0000000000000000000000000000000000000000' as const, currency1: USDG, fee: 500, tickSpacing: 10, hooks: '0x0000000000000000000000000000000000000000' as const };
    const id = v4PoolId(key);
    const thin = '0x2222222222222222222222222222222222222222';
    const rc = (v4tick: number) =>
      fakeRc({ [POOL]: { tick: -204_030, mean: -204_020, card: 23_000 }, [thin]: { tick: -190_000, mean: -190_000, card: 2 } }, { [`${WETH}:${USDG}:500`]: POOL, [`${WETH}:${USDG}:3000`]: thin }, { [id]: v4tick });
    const ok = await checkRouteTwap(rc(-204_025), [v4Leg(PM, key, WETH, USDG, WETH)]);
    expect(ok.status).toBe('ok');
    expect(ok.hops[0]!.reference).toEqual({ kind: 'v3-pair', pool: POOL });
    expect(ok.uncheckedSteps).toBe(0);
    const pushed = await checkRouteTwap(rc(-205_046), [v4Leg(PM, key, WETH, USDG, WETH)]);
    expect(pushed.status).toBe('warn');
    expect(pushed.needsConfirm).toBe(true);
    expect(pushed.worst!.deviationBps).toBeGreaterThan(900);
    // A v4 step that is not between two major assets is counted as unchecked.
    const other = await checkRouteTwap(rc(0), [v4Leg(PM, { ...key, currency1: TOKEN }, WETH, TOKEN, WETH)]);
    expect(other.status).toBe('not_applicable');
    expect(other.uncheckedSteps).toBe(1);
  });
});
