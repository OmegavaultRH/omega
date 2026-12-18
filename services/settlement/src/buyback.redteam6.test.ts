// RT6 economics go-live review: the live buyback planner (buybackLive.ts / buyback.ts).
import { describe, expect, it } from 'vitest';
import type { Hex, PublicClient } from 'viem';
import { planBuyback, PROPOSED_BUYBACK_POLICY, TWAP_FLOOR_HEADROOM_BPS, type MarketQuote } from './buyback.ts';
import { planLiveBuybacks } from './buybackLive.ts';

const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Hex;
const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94' as Hex;
const ADAPTER = '0x00000000000000000000000000000000000000a1' as Hex;
const EXECUTOR = '0x00000000000000000000000000000000000000e1' as Hex;
const RESERVE = '0x00000000000000000000000000000000000000f1' as Hex;
const ZERO = '0x0000000000000000000000000000000000000000' as Hex;

const policy = { ...PROPOSED_BUYBACK_POLICY, maxBatchIn: { [WETH]: 50_000_000_000_000_000n }, lockToken: LOCK, allowlistedAdapters: [ADAPTER] };
const noHistory = { lastAttemptAt: null, consecutiveFailures: 0 };

describe('RT6-E-03: minOut headroom above the on-chain TWAP floor', () => {
  // Typical case: the quote includes price impact (~0.45%), the floor is the fee-net TWAP minus 1%, so the
  // 1%-below-quote bound sits under the floor and minOut gets raised.
  const q: MarketQuote = { adapter: ADAPTER, quotedOut: 995_500n * 10n ** 18n, priceImpactBps: 45n, sources: ['t'], twapFloorOut: 990_000n * 10n ** 18n };

  it('never proposes minOut exactly at the floor read when planning (the executor recomputes it later)', async () => {
    const p = await planBuyback(WETH, 10n ** 18n, policy, noHistory, async () => q, 1_000n);
    expect(p.status).toBe('proposed');
    const floor = q.twapFloorOut!;
    expect(p.quote!.minOut).toBe((floor * (10_000n + TWAP_FLOOR_HEADROOM_BPS) + 9_999n) / 10_000n);
    expect(p.quote!.minOut > floor).toBe(true);
    expect(p.quote!.minOut <= p.quote!.quotedOut).toBe(true);
  });

  it('falls back to the floor when the headroom would exceed the quote', async () => {
    const tight = { ...q, quotedOut: q.twapFloorOut! + 1n };
    const p = await planBuyback(WETH, 10n ** 18n, policy, noHistory, async () => tight, 1_000n);
    expect(p.status).toBe('proposed');
    expect(p.quote!.minOut).toBe(q.twapFloorOut);
  });
});

/** A read-only stand-in for the chain: the executor, adapter, reserve and QuoterV2 as planLiveBuybacks reads them. */
function fakeClient(opts: { now: bigint; purchases: { adapter: Hex; timestamp: bigint }[] }): PublicClient {
  const reads: Record<string, (args: readonly unknown[]) => unknown> = {
    LOCK: () => LOCK,
    WETH: () => WETH,
    maxSlippageBps: () => 100n,
    routeAssets: () => [WETH],
    maxBatchIn: () => 50_000_000_000_000_000n,
    route: () => ({ mid: ZERO, midFee: 0, lockFee: 10_000, set: true }),
    quoteExactIn: () => 1_000_000n * 10n ** 18n,
    twapFloor: () => [1_000_000n * 10n ** 18n, 990_000n * 10n ** 18n],
    reserved: () => 10n ** 18n,
    purchaseCount: () => BigInt(opts.purchases.length),
    getPurchase: (a) => ({ ...opts.purchases[Number(a[0]) - 1]!, attemptId: 1n, assetIn: WETH, blockNumber: 1n, amountIn: 1n, lockOut: 1n, quotedOut: 1n }),
    markets: () => [WETH, 1800, ZERO],
  };
  return {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => reads[functionName]!(args ?? []),
    simulateContract: async () => ({ result: [995_500n * 10n ** 18n, [], [], 0n] }),
    getBlock: async () => ({ timestamp: opts.now }),
  } as unknown as PublicClient;
}

describe('RT6-E-03: the live planner waits for the TWAP window after the last purchase', () => {
  const live = { executor: EXECUTOR, adapter: ADAPTER, reserve: RESERVE };

  it('skips while the last on-chain buyback is inside the 30-minute window (the CLI passes no history)', async () => {
    const c = fakeClient({ now: 10_000n, purchases: [{ adapter: ADAPTER, timestamp: 10_000n - 60n }] });
    const [p] = await planLiveBuybacks(c, live);
    expect(p!.status).toBe('skipped');
    expect(p!.reasons.join(' ')).toMatch(/TWAP window/);
  });

  it('proposes once the window has passed, and ignores forwarded-$LOCK purchases (adapter 0)', async () => {
    const c = fakeClient({ now: 10_000n, purchases: [{ adapter: ADAPTER, timestamp: 10_000n - 1_801n }, { adapter: ZERO, timestamp: 10_000n - 5n }] });
    const [p] = await planLiveBuybacks(c, live);
    expect(p!.status).toBe('proposed');
  });

  it('proposes on a fresh deployment (no purchases yet)', async () => {
    const c = fakeClient({ now: 10_000n, purchases: [] });
    const [p] = await planLiveBuybacks(c, live);
    expect(p!.status).toBe('proposed');
  });
});
