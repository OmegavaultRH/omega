/**
 * Buyback planner (docs/settlement-policy.md §3). PROPOSES ONLY: it builds a bounded quote and the unsigned
 * `executeBuyback(Quote)` calldata for human/keeper review. It holds no key, never signs, never submits.
 * Live buybacks start once the $LOCK token and a reviewed market are configured.
 */
import { encodeFunctionData, type Hex } from 'viem';
import { BuybackExecutor_ABI, type Db } from '@omega/indexer';

export interface BuybackPolicy {
  /** ≤ 1000 (contract hard cap). Proposed 100. */
  maxSlippageBps: bigint;
  /** ≤ 900 (MAX_QUOTE_TTL). Proposed 300. */
  quoteTtlSeconds: bigint;
  /** Per-asset batch cap; 0 or missing disables buybacks for the asset. */
  maxBatchIn: Readonly<Record<string, bigint>>;
  /** Proposed: once per day per asset. */
  minIntervalSeconds: bigint;
  /** Proposed ≤ 50 bps (0.5%). */
  maxPriceImpactBps: bigint;
  /** $LOCK token (HoodLock LOCK 0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94 on 4663). */
  lockToken: Hex | null;
  allowlistedAdapters: readonly Hex[];
}

export const PROPOSED_BUYBACK_POLICY: BuybackPolicy = {
  maxSlippageBps: 100n,
  quoteTtlSeconds: 300n,
  maxBatchIn: {},
  minIntervalSeconds: 86_400n,
  maxPriceImpactBps: 50n,
  lockToken: null,
  allowlistedAdapters: [],
};

export interface MarketQuote {
  adapter: Hex;
  quotedOut: bigint;
  priceImpactBps: bigint;
  /** Pricing sources consulted (e.g. pool reserves + aggregator). Never an admin-set price. */
  sources: string[];
  /**
   * Executor's on-chain floor: `BuybackExecutor.twapFloor(adapter, assetIn, amountIn)` (RT-06). The executor reverts
   * `BelowTwapFloor` when minOut is under it, so the planner never proposes such a batch. Null = could not be read.
   */
  twapFloorOut?: bigint | null;
}

export type QuoteSource = (assetIn: Hex, amountIn: bigint) => Promise<MarketQuote | null>;

export interface AttemptHistory {
  lastAttemptAt: bigint | null;
  consecutiveFailures: number;
}

export interface BuybackProposal {
  asset: Hex;
  status: 'proposed' | 'skipped' | 'blocked';
  reasons: string[];
  quote: { adapter: Hex; assetIn: Hex; amountIn: bigint; quotedOut: bigint; minOut: bigint; issuedAt: bigint; expiry: bigint } | null;
  /** Unsigned calldata for BuybackExecutor.executeBuyback — for review only. */
  calldata: Hex | null;
  signing: 'never: proposal only';
}

/**
 * Headroom above the executor's TWAP floor when minOut is raised to it (RT6-E-03). The executor recomputes the floor in
 * the block that executes the buyback; the 30-minute window slides meanwhile, so a minOut exactly at the floor read
 * when planning reverts BelowTwapFloor as soon as the mean tick drifts one tick toward more $LOCK. 25 bps covers
 * ~25 ticks of drift (a 1.5% price change across the window, over a 5-minute quote) and stays far below the quote.
 */
export const TWAP_FLOOR_HEADROOM_BPS = 25n;

/** Failure backoff: 15 min doubling to 6 h. */
export function failureBackoffSeconds(consecutiveFailures: number): bigint {
  if (consecutiveFailures <= 0) return 0n;
  const s = 900n * 2n ** BigInt(consecutiveFailures - 1);
  return s > 21_600n ? 21_600n : s;
}

export function validatePolicy(p: BuybackPolicy): string[] {
  const e: string[] = [];
  if (p.maxSlippageBps < 0n || p.maxSlippageBps > 1000n) e.push('maxSlippageBps must be within 0..1000 (contract hard cap)');
  if (p.quoteTtlSeconds <= 0n || p.quoteTtlSeconds > 900n) e.push('quoteTtlSeconds must be within 1..900 (MAX_QUOTE_TTL)');
  return e;
}

export async function planBuyback(
  asset: Hex,
  reserved: bigint,
  policy: BuybackPolicy,
  history: AttemptHistory,
  quotes: QuoteSource,
  now: bigint,
): Promise<BuybackProposal> {
  const base = { asset: asset.toLowerCase() as Hex, quote: null, calldata: null, signing: 'never: proposal only' as const };
  const errs = validatePolicy(policy);
  if (errs.length) return { ...base, status: 'blocked', reasons: errs };
  if (!policy.lockToken) return { ...base, status: 'blocked', reasons: ['$LOCK token address not set; funds stay reserved'] };
  if (policy.allowlistedAdapters.length === 0) return { ...base, status: 'blocked', reasons: ['no reviewed, allowlisted $LOCK market adapter; funds stay reserved'] };
  const cap = policy.maxBatchIn[asset.toLowerCase()] ?? 0n;
  if (cap === 0n) return { ...base, status: 'skipped', reasons: ['batch cap is 0 for this asset (buybacks disabled)'] };
  if (reserved === 0n) return { ...base, status: 'skipped', reasons: ['nothing reserved'] };
  if (history.lastAttemptAt !== null) {
    const wait = history.consecutiveFailures > 0 ? failureBackoffSeconds(history.consecutiveFailures) : policy.minIntervalSeconds;
    if (now < history.lastAttemptAt + wait) return { ...base, status: 'skipped', reasons: [`next attempt not before ${history.lastAttemptAt + wait}`] };
  }
  let amountIn = reserved < cap ? reserved : cap;
  const reasons: string[] = [];
  if (history.consecutiveFailures >= 2) {
    amountIn = amountIn / 2n;
    reasons.push('batch halved after 2 consecutive failures');
  }
  if (history.consecutiveFailures >= 3) reasons.push('ALERT: 3+ consecutive failures');
  if (amountIn === 0n) return { ...base, status: 'skipped', reasons: [...reasons, 'amount rounds to 0'] };
  const q = await quotes(asset, amountIn);
  if (!q) return { ...base, status: 'skipped', reasons: [...reasons, 'no quote available; funds stay reserved'] };
  if (!policy.allowlistedAdapters.map((a) => a.toLowerCase()).includes(q.adapter.toLowerCase())) return { ...base, status: 'blocked', reasons: [...reasons, 'quote adapter is not allowlisted'] };
  if (q.quotedOut === 0n) return { ...base, status: 'skipped', reasons: [...reasons, 'zero quoted output'] };
  if (q.priceImpactBps > policy.maxPriceImpactBps) return { ...base, status: 'skipped', reasons: [...reasons, `price impact ${q.priceImpactBps} bps > ${policy.maxPriceImpactBps}`] };
  let minOut = (q.quotedOut * (10_000n - policy.maxSlippageBps)) / 10_000n;
  if (q.twapFloorOut === undefined || q.twapFloorOut === null)
    return { ...base, status: 'skipped', reasons: [...reasons, 'TWAP floor could not be read from the executor; funds stay reserved'] };
  // The executor refuses minOut below its TWAP floor. When the live quote still clears the floor, ask for the floor
  // (tighter than the slippage bound, never above the quote); otherwise the market is off the average: skip.
  if (q.quotedOut < q.twapFloorOut)
    return { ...base, status: 'skipped', reasons: [...reasons, `quoted ${q.quotedOut} is below the on-chain TWAP floor ${q.twapFloorOut} (quote off-market or price moved); funds stay reserved`] };
  if (minOut < q.twapFloorOut) {
    const padded = (q.twapFloorOut * (10_000n + TWAP_FLOOR_HEADROOM_BPS) + 9_999n) / 10_000n;
    if (padded <= q.quotedOut) {
      minOut = padded;
      reasons.push(`minOut raised to the on-chain TWAP floor + ${TWAP_FLOOR_HEADROOM_BPS} bps (the floor is recomputed when the buyback executes)`);
    } else {
      minOut = q.twapFloorOut;
      reasons.push('minOut raised to the on-chain TWAP floor (no room for headroom under the quote: the floor may move before execution)');
    }
  }
  const quote = { adapter: q.adapter, assetIn: asset, amountIn, quotedOut: q.quotedOut, minOut, issuedAt: now, expiry: now + policy.quoteTtlSeconds };
  const calldata = encodeFunctionData({ abi: BuybackExecutor_ABI, functionName: 'executeBuyback', args: [quote] } as never);
  return { ...base, status: 'proposed', reasons: [...reasons, `sources: ${q.sources.join(', ')}`], quote, calldata };
}

export function recordProposal(db: Db, chainId: number, p: BuybackProposal, now = new Date()): string {
  const id = `${chainId}:${p.asset}:${now.toISOString()}`;
  db.prepare('INSERT OR REPLACE INTO buyback_proposals (id, chain_id, asset, created_at, proposal) VALUES (?, ?, ?, ?, ?)').run(
    id,
    chainId,
    p.asset,
    now.toISOString(),
    JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  );
  return id;
}
