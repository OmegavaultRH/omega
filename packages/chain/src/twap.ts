/**
 * "Was the price just pushed?" check for Uniswap v3 hops (red team round 4, §5: a pool pushed BEFORE the user quotes
 * gives a bad minAmountOut that no contract can detect, because the quote itself is taken at the pushed price).
 *
 * For every Uniswap v3 pool a route touches, read the pool's current tick (slot0) and its time-weighted average tick
 * over the last TWAP_WINDOW_SECONDS with `observe([window, 0])`, then compare them:
 *
 *  - ok:          the pool price is within the threshold of its 30-minute average;
 *  - warn:        it is further away than the threshold. `againstUser` says whether the move makes the user's rate
 *                 WORSE than the average (the dangerous direction: a push before the quote, then a back-run);
 *  - unavailable: the average could not be read (observe reverts with 'OLD' because the pool keeps too little price
 *                 history, a new pool, or the read failed). The apps say "couldn't check the average price"; they
 *                 never present that as safe and never block silently.
 *
 * Window: 30 minutes. A shorter window (e.g. 5 min) follows a push the attacker keeps up for only a few blocks, and
 * longer windows (1 h+) flag ordinary market moves more often. Keeping a pool pushed for 30 minutes costs the attacker
 * real money against arbitrage, which is the property we want; the live WETH/USDG pools keep 2,500 to 23,000
 * observations (checked 2026-12-16), far more than 30 minutes of history.
 *
 * Thresholds: 2% (200 bps) when both tokens of the pool are major assets (WETH and USDG on Robinhood Chain, list
 * below; ETH is quoted as WETH): ETH rarely moves 2% against its own half-hour average, and a 2% push on the 0.05% WETH/USDG
 * pool is exactly the size that makes a sandwich pay. Every other pool: 5% (500 bps), because new or thin tokens move
 * that much on ordinary trading and a lower bar would warn on most swaps (warning fatigue).
 *
 * Uniswap v4 steps between two major assets (a WETH/USDG v4 pool, native ETH counted as WETH) have no built-in average,
 * so their current price is compared with the 30-minute average of the deepest Uniswap v3 pool of the same pair
 * (`reference: 'v3-pair'`). A push on the v4 pool then shows up just like a push on a v3 pool.
 *
 * This is a WARNING, not a protection: a price held for a long time moves the average too, and other Uniswap v2/v4 or
 * Pons curve steps of a route have no average to compare against (reported as `uncheckedSteps`).
 */
import { getAddress, parseAbi, type Address } from 'viem';
import type { ReadClient } from './read.ts';
import { decodeV3Path, decodeV4Hops, UNIVERSAL_LEG_KIND, type UniversalLeg, type V4PoolKey } from './universalSwap.ts';
import { FACTORY_ABI, UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';
import { UNISWAP_V4_DEPLOYMENTS } from './aggregators.ts';
import { v4PoolId } from './tokenRouting.ts';

export const TWAP_WINDOW_SECONDS = 1800;
/** Warn threshold for pools whose two tokens are both major assets (see MAJOR_TWAP_TOKENS). */
export const TWAP_WARN_BPS_MAJOR = 200;
/** Warn threshold for every other pool. */
export const TWAP_WARN_BPS_OTHER = 500;

/** Major assets per chain (lower-case): WETH and USDG on Robinhood Chain. */
export const MAJOR_TWAP_TOKENS: Readonly<Record<number, readonly Address[]>> = {
  4663: ['0x0bd7d308f8e1639fab988df18a8011f41eacad73', '0x5fc5360d0400a0fd4f2af552add042d716f1d168'],
};

const STATE_VIEW_SLOT0_ABI = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)']);
const POOL_LIQUIDITY_ABI = parseAbi(['function liquidity() view returns (uint128)']);
const ZERO = '0x0000000000000000000000000000000000000000';

export const V3_ORACLE_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);

// ------------------------------------------------------------------------------------------------ pure math

/**
 * Arithmetic mean tick from `observe([window, 0])` (tickCumulatives[0] = `window` seconds ago, [1] = now), rounded
 * toward negative infinity exactly like Uniswap's OracleLibrary.consult.
 */
export function meanTickFromCumulatives(tickCumulativeAgo: bigint, tickCumulativeNow: bigint, windowSeconds: number): number {
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) throw new Error('window must be a positive whole number of seconds');
  const w = BigInt(windowSeconds);
  const delta = tickCumulativeNow - tickCumulativeAgo;
  let mean = delta / w; // BigInt division truncates toward zero, like Solidity
  if (delta < 0n && delta % w !== 0n) mean -= 1n;
  return Number(mean);
}

/** Price of token1 in token0 units (raw base units) at a tick: 1.0001^tick. */
export function tickToPrice(tick: number): number {
  return Math.pow(1.0001, tick);
}

/** Relative difference of the price at `currentTick` versus `meanTick`, in bps (positive = token1 got more expensive). */
export function tickDeviationBps(currentTick: number, meanTick: number): number {
  return Math.round((Math.pow(1.0001, currentTick - meanTick) - 1) * 10_000);
}

/**
 * How much better (positive) or worse (negative) the user's rate through this pool is now than at the average, in bps.
 * zeroForOne (tokenIn is token0): the user receives token1, so a higher tick is better for them.
 */
export function userDeviationBps(tokenIn: Address, tokenOut: Address, currentTick: number, meanTick: number): number {
  const zeroForOne = BigInt(tokenIn) < BigInt(tokenOut);
  return zeroForOne ? tickDeviationBps(currentTick, meanTick) : tickDeviationBps(meanTick, currentTick);
}

export function twapThresholdBps(chainId: number, a: Address, b: Address): number {
  const major = (MAJOR_TWAP_TOKENS[chainId] ?? []).map((x) => x.toLowerCase());
  return major.includes(a.toLowerCase()) && major.includes(b.toLowerCase()) ? TWAP_WARN_BPS_MAJOR : TWAP_WARN_BPS_OTHER;
}

// ------------------------------------------------------------------------------------------------ types

export interface V3Hop {
  /** v3 pool address; for a v4 step checked against its pair's v3 average, the v4 pool id. */
  pool: Address;
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
}

export interface TwapHopCheck extends V3Hop {
  status: 'ok' | 'warn' | 'unavailable';
  thresholdBps: number;
  windowSeconds: number;
  currentTick?: number;
  meanTick?: number;
  /** Signed: + the user's rate is better than the average, − worse. */
  userDeviationBps?: number;
  /** |deviation| in bps. */
  deviationBps?: number;
  /** The move makes the user's rate worse than the average. */
  againstUser?: boolean;
  observationCardinality?: number;
  reason?: string;
  /** Set when the average comes from another pool: the v3 pool of the same pair (v4 steps). */
  reference?: { kind: 'v3-pair'; pool: Address };
}

export interface TwapCheck {
  status: 'ok' | 'warn' | 'unavailable' | 'not_applicable';
  windowSeconds: number;
  hops: TwapHopCheck[];
  /** The hop with the largest move (warn hops first). */
  worst?: TwapHopCheck;
  /** Route steps that are not Uniswap v3 (v2, v4, Pons curve): no average to compare with. */
  uncheckedSteps: number;
  /** A warn hop moved the price against the user: the apps ask for an explicit confirmation. */
  needsConfirm: boolean;
  blockNumber?: bigint;
}

// ------------------------------------------------------------------------------------------------ reads

/** One pool. Never throws: any failure is `unavailable` with a plain reason. */
export async function checkPoolTwap(rc: ReadClient, hop: V3Hop, o: { blockNumber?: bigint; windowSeconds?: number } = {}): Promise<TwapHopCheck> {
  const windowSeconds = o.windowSeconds ?? TWAP_WINDOW_SECONDS;
  const thresholdBps = twapThresholdBps(rc.chain.id, hop.tokenIn, hop.tokenOut);
  const base: TwapHopCheck = { ...hop, status: 'unavailable', thresholdBps, windowSeconds };
  const at = o.blockNumber !== undefined ? { blockNumber: o.blockNumber } : {};
  const address = getAddress(hop.pool);
  // slot0 and observe are independent reads at the same block: one round trip.
  const [s0, ob] = await Promise.all([
    rc.client.readContract({ address, abi: V3_ORACLE_ABI, functionName: 'slot0', ...at }).then((v) => ({ v }), (e: unknown) => ({ e })),
    rc.client.readContract({ address, abi: V3_ORACLE_ABI, functionName: 'observe', args: [[windowSeconds, 0]], ...at }).then((v) => ({ v }), (e: unknown) => ({ e })),
  ]);
  if (!('v' in s0)) return { ...base, reason: 'The pool price could not be read.' };
  const slot0 = s0.v;
  const currentTick = Number(slot0[1]);
  const observationCardinality = Number(slot0[3]);
  if (!('v' in ob)) {
    const old = /OLD/.test((ob.e as Error)?.message ?? '');
    return { ...base, currentTick, observationCardinality, reason: old || observationCardinality <= 1 ? 'The pool does not keep enough price history to compare with.' : 'The average price could not be read.' };
  }
  const cums: readonly bigint[] = ob.v[0];
  const meanTick = meanTickFromCumulatives(cums[0]!, cums[1]!, windowSeconds);
  const u = userDeviationBps(hop.tokenIn, hop.tokenOut, currentTick, meanTick);
  const dev = Math.abs(u);
  return { ...base, status: dev > thresholdBps ? 'warn' : 'ok', currentTick, meanTick, userDeviationBps: u, deviationBps: dev, againstUser: u < 0, observationCardinality };
}

/** Combine per-hop results. Pure (exported for tests). */
export function summarizeTwap(hops: readonly TwapHopCheck[], uncheckedSteps: number, windowSeconds = TWAP_WINDOW_SECONDS, blockNumber?: bigint): TwapCheck {
  const warn = hops.filter((h) => h.status === 'warn');
  const status: TwapCheck['status'] = hops.length === 0 ? 'not_applicable' : warn.length ? 'warn' : hops.some((h) => h.status === 'unavailable') ? 'unavailable' : 'ok';
  const pick = (warn.length ? warn : hops.filter((h) => h.status === 'ok')).slice().sort((a, b) => (b.deviationBps ?? 0) - (a.deviationBps ?? 0))[0] ?? hops.find((h) => h.status === 'unavailable');
  return { status, windowSeconds, hops: [...hops], ...(pick ? { worst: pick } : {}), uncheckedSteps, needsConfirm: warn.some((h) => h.againstUser), ...(blockNumber !== undefined ? { blockNumber } : {}) };
}

/** Every pool of a set of v3 hops; never throws. */
export async function checkHopsTwap(rc: ReadClient, hops: readonly V3Hop[], o: { blockNumber?: bigint; windowSeconds?: number; uncheckedSteps?: number } = {}): Promise<TwapCheck> {
  const res = await Promise.all(hops.map((h) => checkPoolTwap(rc, h, o)));
  return summarizeTwap(res, o.uncheckedSteps ?? 0, o.windowSeconds ?? TWAP_WINDOW_SECONDS, o.blockNumber);
}

/** The v3 pools of a packed path (tokens + fees), found through the Uniswap v3 factory. Missing pools are skipped. */
export async function v3HopsFromPath(rc: ReadClient, path: { tokens: readonly Address[]; fees: readonly number[] }, blockNumber?: bigint): Promise<V3Hop[]> {
  const d = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  if (!d) return [];
  const out = await Promise.all(
    path.fees.map(async (fee, i) => {
      const tokenIn = path.tokens[i]!.toLowerCase() as Address;
      const tokenOut = path.tokens[i + 1]!.toLowerCase() as Address;
      try {
        const pool = (await rc.client.readContract({ address: d.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [getAddress(tokenIn), getAddress(tokenOut), fee], ...(blockNumber !== undefined ? { blockNumber } : {}) })).toLowerCase() as Address;
        return /^0x0{40}$/.test(pool) ? null : { pool, tokenIn, tokenOut, fee };
      } catch {
        return null;
      }
    }),
  );
  return out.filter((x): x is V3Hop => !!x);
}

const isMajor = (chainId: number, a: Address) => (MAJOR_TWAP_TOKENS[chainId] ?? []).some((x) => x.toLowerCase() === a.toLowerCase());

/** The deepest Uniswap v3 pool (most in-range liquidity) of a pair, or null. */
export async function deepestV3Pool(rc: ReadClient, a: Address, b: Address, blockNumber?: bigint): Promise<V3Hop | null> {
  const found = await Promise.all([100, 500, 3000, 10000].map((fee) => v3HopsFromPath(rc, { tokens: [a, b], fees: [fee] }, blockNumber)));
  const at = blockNumber !== undefined ? { blockNumber } : {};
  let best: { hop: V3Hop; liq: bigint } | null = null;
  for (const h of found.flat()) {
    const liq = await rc.client.readContract({ address: getAddress(h.pool), abi: POOL_LIQUIDITY_ABI, functionName: 'liquidity', ...at }).catch(() => 0n);
    if (liq > 0n && (!best || liq > best.liq)) best = { hop: h, liq };
  }
  return best?.hop ?? null;
}

/**
 * A Uniswap v4 step between two major assets: its current price against the 30-minute average of the same pair's
 * deepest v3 pool. null when the step is not a major pair (then it counts as unchecked). Never throws.
 */
export async function checkV4StepTwap(rc: ReadClient, key: V4PoolKey, zeroForOne: boolean, o: { blockNumber?: bigint; windowSeconds?: number } = {}): Promise<TwapHopCheck | null> {
  const chainId = rc.chain.id;
  const v4 = UNISWAP_V4_DEPLOYMENTS[chainId];
  const weth = UNISWAP_V3_DEPLOYMENTS[chainId]?.weth;
  if (!v4 || !weth) return null;
  const asErc = (c: Address) => (c.toLowerCase() === ZERO ? (weth.toLowerCase() as Address) : (c.toLowerCase() as Address));
  const c0 = asErc(key.currency0);
  const c1 = asErc(key.currency1);
  if (c0 === c1 || !isMajor(chainId, c0) || !isMajor(chainId, c1)) return null;
  const tokenIn = zeroForOne ? c0 : c1;
  const tokenOut = zeroForOne ? c1 : c0;
  const windowSeconds = o.windowSeconds ?? TWAP_WINDOW_SECONDS;
  const poolId = v4PoolId(key) as Address;
  const base: TwapHopCheck = { pool: poolId, tokenIn, tokenOut, fee: key.fee, status: 'unavailable', thresholdBps: twapThresholdBps(chainId, tokenIn, tokenOut), windowSeconds };
  const ref = await deepestV3Pool(rc, tokenIn, tokenOut, o.blockNumber).catch(() => null);
  if (!ref) return { ...base, reason: 'There is no Uniswap v3 pool of this pair to compare with.' };
  const refCheck = await checkPoolTwap(rc, ref, o);
  const withRef = { ...base, reference: { kind: 'v3-pair' as const, pool: ref.pool } };
  if (refCheck.meanTick === undefined) return { ...withRef, reason: refCheck.reason ?? 'The average price could not be read.' };
  let tick: number;
  try {
    const s0 = await rc.client.readContract({ address: getAddress(v4.stateView), abi: STATE_VIEW_SLOT0_ABI, functionName: 'getSlot0', args: [poolId], ...(o.blockNumber !== undefined ? { blockNumber: o.blockNumber } : {}) });
    tick = Number(s0[1]);
  } catch {
    return { ...withRef, reason: 'The pool price could not be read.' };
  }
  // v4 ticks are in currency0/currency1 order (native ETH = 0x0). Bring them into the sorted-ERC-20 order of the v3 pool.
  if (BigInt(c0) > BigInt(c1)) tick = -tick;
  const meanTick = refCheck.meanTick;
  const u = userDeviationBps(tokenIn, tokenOut, tick, meanTick);
  const dev = Math.abs(u);
  return { ...withRef, status: dev > base.thresholdBps ? 'warn' : 'ok', currentTick: tick, meanTick, userDeviationBps: u, deviationBps: dev, againstUser: u < 0, ...(refCheck.observationCardinality !== undefined ? { observationCardinality: refCheck.observationCardinality } : {}) };
}

/**
 * Route legs (universal adapter / any-token routes): v3 legs are checked pool by pool, v4 steps between major assets
 * against the pair's v3 average, other legs are counted as unchecked.
 */
export async function checkRouteTwap(rc: ReadClient, legs: readonly UniversalLeg[], o: { blockNumber?: bigint; windowSeconds?: number } = {}): Promise<TwapCheck> {
  const hops: V3Hop[] = [];
  const extra: TwapHopCheck[] = [];
  let unchecked = 0;
  for (const leg of legs) {
    if (leg.kind === UNIVERSAL_LEG_KIND.v4) {
      const steps = decodeV4Hops(leg.data) ?? [];
      if (!steps.length) unchecked += 1;
      for (const st of steps) {
        const c = await checkV4StepTwap(rc, st.key, st.zeroForOne, o).catch(() => null);
        if (c) extra.push(c);
        else unchecked += 1;
      }
      continue;
    }
    if (leg.kind !== UNIVERSAL_LEG_KIND.v3) {
      unchecked += 1;
      continue;
    }
    const path = decodeV3Path(leg.data);
    if (!path) {
      unchecked += 1;
      continue;
    }
    const found = await v3HopsFromPath(rc, path, o.blockNumber);
    unchecked += path.fees.length - found.length;
    hops.push(...found);
  }
  const v3 = await Promise.all(hops.map((h) => checkPoolTwap(rc, h, o)));
  return summarizeTwap([...v3, ...extra], unchecked, o.windowSeconds ?? TWAP_WINDOW_SECONDS, o.blockNumber);
}

// ------------------------------------------------------------------------------------------------ wording

const pct = (bps: number) => `${(bps / 100).toFixed(bps >= 1000 ? 0 : 1)}%`;
const minutes = (s: number) => `${Math.round(s / 60)}-minute`;

/**
 * Plain review text, shared by web, extension and mobile. null when there is nothing to say (all ok, nothing unchecked).
 * Never says "safe" or "protected": the check only compares two prices.
 */
export function twapWarningText(c: TwapCheck): { tone: 'warn' | 'info'; title: string; body: string } | null {
  const w = c.worst;
  if (c.status === 'warn' && w) {
    const d = w.deviationBps ?? 0;
    if (w.againstUser) {
      return {
        tone: 'warn',
        title: 'The price just moved against you',
        body: `The pool price is ${pct(d)} worse for you than its ${minutes(c.windowSeconds)} average. Someone may have pushed it just before your swap. Wait a few minutes and get a new price, or use a smaller amount.`,
      };
    }
    return {
      tone: 'info',
      title: 'The price just moved',
      body: `The pool price is ${pct(d)} away from its ${minutes(c.windowSeconds)} average (in your favour right now). It may move back before your swap goes through; the minimum you get still applies.`,
    };
  }
  if (c.status === 'unavailable') {
    return { tone: 'info', title: 'Couldn’t check the average price', body: `${c.worst?.reason ?? 'The average price could not be read.'} This does not mean the price is fine: check the amount you get before you approve.` };
  }
  if (c.uncheckedSteps > 0) {
    return { tone: 'info', title: 'Average price not checked for every step', body: `${c.uncheckedSteps} step${c.uncheckedSteps > 1 ? 's' : ''} of this route ${c.uncheckedSteps > 1 ? 'have' : 'has'} no average price to compare with, so ${c.uncheckedSteps > 1 ? 'they were' : 'it was'} not checked.` };
  }
  return null;
}

/** Short one-line summary for a review row ("Within 0.1% of the 30-minute average"). */
export function twapRowText(c: TwapCheck): string {
  const w = c.worst;
  if (c.status === 'not_applicable') return 'Not checked (no pool on this route has an average price to compare with)';
  if (c.status === 'unavailable') return 'Couldn’t check';
  if (!w || w.deviationBps === undefined) return 'Couldn’t check';
  if (w.deviationBps === 0) return `At the ${minutes(c.windowSeconds)} average`;
  const dir = w.againstUser ? 'worse for you than' : 'better for you than';
  return `${c.status === 'warn' ? 'Moved: ' : ''}${pct(w.deviationBps)} ${dir} the ${minutes(c.windowSeconds)} average`;
}
