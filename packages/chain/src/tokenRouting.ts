/**
 * Routing for ANY token on Robinhood Chain (4663) and Base (8453, Uniswap only, no Pons): pool discovery (Uniswap v3 factory + v4 StateView), recent-pool
 * listing (factory / PoolManager logs), and best-route quoting (QuoterV2 multi-hop + v4 Quoter) shaped for the
 * OmegaUniversalSwapAdapter's fee rule (fee always in a fee asset: input, else output, else a fee-asset middle).
 * Everything is read-only eth_call / eth_getLogs.
 */
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, parseAbiItem, type Address, type Hex } from 'viem';
import type { ReadClient } from './read.ts';
import { UNISWAP_V3_DEPLOYMENTS, UNISWAP_V3_FEE_TIERS, FACTORY_ABI, POOL_ABI, minimumReceived } from './uniswap.ts';
import { REMOTE_CHAINS, remoteChain } from './remoteChains.ts';
import { UNISWAP_V4_DEPLOYMENTS, V4_POOL_PARAMS } from './aggregators.ts';
import { ERC20_META_ABI } from './anyToken.ts';
import { APPROVED_V4_HOOKS, PONS_4663, PONS_POOL_PARAMS, PONS_V2_VENUE_DEPLOYMENTS, UNISWAP_V2_DEPLOYMENTS, ponsCurveBlocker, ponsCurveBuyOut, ponsCurveSellOut, ponsV3HookOf, quoteV2Path, readPonsV2Launch, readV2Pair, v4PoolAllowed } from './launchpads.ts';
import {
  encodeV3Path,
  sortCurrencies,
  universalFee,
  universalFeeSide,
  UNIVERSAL_DEFAULT_FEES,
  ponsCurveLeg,
  v2Leg,
  v3Leg,
  v4Leg,
  ZERO_ADDR,
  type UniversalFeeSide,
  type UniversalLeg,
  type UniversalSwapQuoteStruct,
  type V4PoolKey,
} from './universalSwap.ts';

export const USDG_4663 = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
/** Circle's native USDC on Base (symbol USDC, 6 decimals read on chain 2026-12-21). */
export const USDC_8453 = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as const;
/**
 * Fee assets the deployment config lists: 4663 deploy/mainnet.config.template.json economics.erc20FeeAssets + WETH;
 * 8453 deploy/base.config.json (DeployOmegaBase lists ETH, WETH and swapRouter.stableAssets = USDC as fee assets).
 */
export const DEFAULT_FEE_ASSETS: Readonly<Record<number, readonly Address[]>> = {
  4663: [UNISWAP_V3_DEPLOYMENTS[4663]!.weth, USDG_4663],
  8453: [UNISWAP_V3_DEPLOYMENTS[8453]!.weth, USDC_8453],
  // Arbitrum One, OP Mainnet, Ethereum: the same remote-chain phase as Base (DeployOmegaRemote lists ETH, WETH and
  // swapRouter.stableAssets = Circle's USDC as fee assets; contracts/deploy/<chain>.config.json).
  ...Object.fromEntries(REMOTE_CHAINS.filter((c) => c.chainId !== 8453).map((c) => [c.chainId, [c.weth.toLowerCase() as Address, c.usdc.address.toLowerCase() as Address]])),
};
export const DEFAULT_STABLE_ASSETS: Readonly<Record<number, readonly Address[]>> = {
  4663: [USDG_4663],
  8453: [USDC_8453],
  ...Object.fromEntries(REMOTE_CHAINS.filter((c) => c.chainId !== 8453).map((c) => [c.chainId, [c.usdc.address.toLowerCase() as Address]])),
};

/** Display symbol of a fee asset ("WETH", "USDG", "USDC"); a short address for anything else. */
export function feeAssetSymbol(chainId: number, a: Address): string {
  const x = lc(a);
  if (x === lc(UNISWAP_V3_DEPLOYMENTS[chainId]?.weth ?? ZERO_ADDR)) return 'WETH';
  if (x === USDG_4663 && chainId === 4663) return 'USDG';
  if (x === USDC_8453 && chainId === 8453) return 'USDC';
  const remote = remoteChain(chainId);
  if (remote && x === lc(remote.usdc.address)) return remote.usdc.symbol;
  return `${x.slice(0, 6)}…${x.slice(-4)}`;
}

const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128)',
]);
const QUOTER_V2_PATH_ABI = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)']);
const V4_QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const V3_POOL_CREATED = parseAbiItem('event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)');
const V4_INITIALIZE = parseAbiItem('event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)');

const lc = (a: string) => a.toLowerCase() as Address;
const Q96 = 1n << 96n;

export function v4PoolId(key: V4PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }],
      [{ currency0: getAddress(key.currency0), currency1: getAddress(key.currency1), fee: key.fee, tickSpacing: key.tickSpacing, hooks: getAddress(key.hooks) }],
    ),
  );
}

// ------------------------------------------------------------------------------------------------ discovery

export type DiscoveredPool =
  | { venue: 'v3'; pool: Address; fee: number; token: Address; base: Address; liquidity: bigint; baseReserve: bigint }
  | { venue: 'v4'; key: V4PoolKey; poolId: Hex; token: Address; base: Address; liquidity: bigint; baseReserve: bigint; sqrtPriceX96: bigint }
  | { venue: 'v2'; pair: Address; token: Address; base: Address; liquidity: bigint; baseReserve: bigint };

/** Base side of a native v4 pool is reported as WETH (the adapter bridges ETH to WETH at the leg boundary). */
export async function discoverTokenPools(rc: ReadClient, token: Address, opts: { bases?: readonly Address[]; blockNumber?: bigint } = {}): Promise<DiscoveredPool[]> {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  if (!v3) throw new Error(`no Uniswap deployment known for chain ${rc.chain.id}`);
  const blockNumber = opts.blockNumber ?? (await rc.client.getBlockNumber());
  const t = lc(token);
  const bases = (opts.bases ?? DEFAULT_FEE_ASSETS[rc.chain.id] ?? [v3.weth]).map(lc).filter((b) => b !== t);
  const out: DiscoveredPool[] = [];
  const jobs: Promise<void>[] = [];
  // A read that failed for a network reason (not a revert) is remembered: "no pool found" must not be reported when
  // the pools could simply not be read.
  let networkFailure: unknown = null;
  const skip = (e: unknown) => {
    if (networkFailure === null && isNetworkFailure(e)) networkFailure = e;
  };
  for (const base of bases) {
    for (const fee of UNISWAP_V3_FEE_TIERS) {
      jobs.push(
        (async () => {
          const pool = lc(await rc.client.readContract({ address: v3.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [getAddress(t), getAddress(base), fee], blockNumber }));
          if (pool === ZERO_ADDR) return;
          const [liquidity, baseReserve] = await Promise.all([
            rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity', blockNumber }).catch(() => 0n),
            rc.client.readContract({ address: base, abi: ERC20_META_ABI, functionName: 'balanceOf', args: [getAddress(pool)], blockNumber }).catch(() => 0n),
          ]);
          out.push({ venue: 'v3', pool, fee, token: t, base, liquidity, baseReserve });
        })().catch(skip),
      );
    }
  }
  if (UNISWAP_V2_DEPLOYMENTS[rc.chain.id]) {
    for (const base of bases) {
      jobs.push(
        readV2Pair(rc, t, base, blockNumber)
          .then((p) => {
            if (p && p.reserveB > 0n) out.push({ venue: 'v2', pair: p.pair, token: t, base, liquidity: p.reserveB, baseReserve: p.reserveB });
          })
          .catch(skip),
      );
    }
  }
  if (v4) {
    const v4Bases: Address[] = [ZERO_ADDR, ...bases];
    // Approved-hook pools (Pons): LP fee 0, tick spacing 200; the hook is the Pons v2 hook or the token's v3 hook.
    const ponsHooks: Promise<Address[]> = rc.chain.id === 4663 ? ponsV3HookOf(rc, t, blockNumber).then((h) => [PONS_4663.v2Hook, ...(h && h !== PONS_4663.v2Hook ? [h] : [])]) : Promise.resolve([]);
    const params: Promise<{ fee: number; tickSpacing: number; hooks: Address }[]> = ponsHooks.then((hs) => [
      ...V4_POOL_PARAMS.map((p) => ({ fee: p.fee, tickSpacing: p.tickSpacing, hooks: ZERO_ADDR as Address })),
      ...hs.filter((h) => !!APPROVED_V4_HOOKS[rc.chain.id]?.[h]).map((h) => ({ fee: PONS_POOL_PARAMS.fee, tickSpacing: PONS_POOL_PARAMS.tickSpacing, hooks: h })),
    ]);
    const allParams = await params.catch(() => V4_POOL_PARAMS.map((p) => ({ fee: p.fee, tickSpacing: p.tickSpacing, hooks: ZERO_ADDR as Address })));
    for (const b of v4Bases) {
      for (const p of allParams) {
        jobs.push(
          (async () => {
            const [c0, c1] = sortCurrencies(b, t);
            const key: V4PoolKey = { currency0: c0, currency1: c1, fee: p.fee, tickSpacing: p.tickSpacing, hooks: p.hooks };
            const poolId = v4PoolId(key);
            const [slot0, liquidity] = await Promise.all([
              rc.client.readContract({ address: v4.stateView, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [poolId], blockNumber }),
              rc.client.readContract({ address: v4.stateView, abi: STATE_VIEW_ABI, functionName: 'getLiquidity', args: [poolId], blockNumber }),
            ]);
            if (slot0[0] === 0n) return;
            const baseIs0 = lc(c0) === lc(b);
            // In-range virtual reserve of the base side: L/sqrtP (token0) or L*sqrtP (token1), in base units.
            const baseReserve = baseIs0 ? (liquidity * Q96) / slot0[0] : (liquidity * slot0[0]) / Q96;
            out.push({ venue: 'v4', key, poolId, token: t, base: b === ZERO_ADDR ? lc(v4.weth) : b, liquidity, baseReserve, sqrtPriceX96: slot0[0] });
          })().catch(skip),
        );
      }
    }
  }
  await Promise.all(jobs);
  if (out.length === 0 && networkFailure !== null) throw new PoolReadError(networkFailure);
  return out.sort((a, b) => (b.baseReserve > a.baseReserve ? 1 : b.baseReserve < a.baseReserve ? -1 : 0));
}

/** The pools of a token could not be read (network), so "no pool" is unknown, not proven. Retry is safe (reads only). */
export class PoolReadError extends Error {
  constructor(cause: unknown) {
    super('the network did not answer while reading this token’s pools.', { cause });
    this.name = 'PoolReadError';
  }
}

/** True when a read failed because the network did not answer (HTTP error, rate limit, timeout), not with an answer. */
function isNetworkFailure(e: unknown): boolean {
  for (let x = e as { name?: unknown; message?: unknown; cause?: unknown } | null | undefined, i = 0; x && i < 8; x = x.cause as typeof x, i++) {
    if (typeof x.name === 'string' && /^(HttpRequestError|TimeoutError|WebSocketRequestError|LimitExceededRpcError|ResourceUnavailableRpcError)$/.test(x.name)) return true;
    if (typeof x.message === 'string' && /HTTP request failed|timed? ?out|fetch failed|failed to fetch|rate.?limit|too many requests|\b429\b/i.test(x.message)) return true;
  }
  return false;
}

export interface PoolCreation {
  venue: 'v3' | 'v4';
  block: bigint;
  timestamp?: number;
  /** Pool address (v3) or pool id (v4). */
  id: string;
  other: Address;
  fee: number;
  hooks?: Address;
}

/** First pools seen for `token` within the lookback window (default ~2.5M blocks). Earliest first. */
export async function findPoolCreations(rc: ReadClient, token: Address, opts: { lookbackBlocks?: bigint; toBlock?: bigint } = {}): Promise<PoolCreation[]> {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  if (!v3) return [];
  const toBlock = opts.toBlock ?? (await rc.client.getBlockNumber());
  const fromBlock = toBlock > (opts.lookbackBlocks ?? 2_500_000n) ? toBlock - (opts.lookbackBlocks ?? 2_500_000n) : 0n;
  const t = getAddress(token);
  const reqs: Promise<PoolCreation[]>[] = [
    rc.client.getLogs({ address: v3.factory, event: V3_POOL_CREATED, args: { token0: t }, fromBlock, toBlock }).then((ls) => ls.map((l) => ({ venue: 'v3' as const, block: l.blockNumber!, id: lc(l.args.pool!), other: lc(l.args.token1!), fee: Number(l.args.fee) }))),
    rc.client.getLogs({ address: v3.factory, event: V3_POOL_CREATED, args: { token1: t }, fromBlock, toBlock }).then((ls) => ls.map((l) => ({ venue: 'v3' as const, block: l.blockNumber!, id: lc(l.args.pool!), other: lc(l.args.token0!), fee: Number(l.args.fee) }))),
  ];
  if (v4) {
    reqs.push(rc.client.getLogs({ address: v4.poolManager, event: V4_INITIALIZE, args: { currency0: t }, fromBlock, toBlock }).then((ls) => ls.map((l) => ({ venue: 'v4' as const, block: l.blockNumber!, id: l.args.id!, other: lc(l.args.currency1!), fee: Number(l.args.fee), hooks: lc(l.args.hooks!) }))));
    reqs.push(rc.client.getLogs({ address: v4.poolManager, event: V4_INITIALIZE, args: { currency1: t }, fromBlock, toBlock }).then((ls) => ls.map((l) => ({ venue: 'v4' as const, block: l.blockNumber!, id: l.args.id!, other: lc(l.args.currency0!), fee: Number(l.args.fee), hooks: lc(l.args.hooks!) }))));
  }
  const all = (await Promise.all(reqs.map((r) => r.catch(() => [] as PoolCreation[])))).flat().sort((a, b) => (a.block < b.block ? -1 : 1));
  if (all[0]) {
    const b = await rc.client.getBlock({ blockNumber: all[0].block }).catch(() => undefined);
    if (b) all[0].timestamp = Number(b.timestamp);
  }
  return all;
}

export interface RecentPoolToken {
  token: Address;
  venue: 'v3' | 'v4';
  base: Address;
  block: bigint;
  id: string;
  fee: number;
  hooks: Address;
}

/**
 * Tokens that recently got a pool against a fee asset or native ETH (v3 PoolCreated + v4 Initialize logs). Newest
 * first, one entry per token. This is DISCOVERY, not endorsement: every entry still needs the risk check.
 */
export async function recentPoolTokens(rc: ReadClient, opts: { lookbackBlocks?: bigint; limit?: number; toBlock?: bigint } = {}): Promise<RecentPoolToken[]> {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  if (!v3) return [];
  const toBlock = opts.toBlock ?? (await rc.client.getBlockNumber());
  const lb = opts.lookbackBlocks ?? 400_000n;
  const fromBlock = toBlock > lb ? toBlock - lb : 0n;
  const bases = new Set<string>([...(DEFAULT_FEE_ASSETS[rc.chain.id] ?? []).map(lc), ZERO_ADDR]);
  const rows: RecentPoolToken[] = [];
  const v3Logs = await rc.client.getLogs({ address: v3.factory, event: V3_POOL_CREATED, fromBlock, toBlock }).catch(() => []);
  for (const l of v3Logs) {
    const a = lc(l.args.token0!), b = lc(l.args.token1!);
    const base = bases.has(a) ? a : bases.has(b) ? b : null;
    if (!base) continue;
    rows.push({ token: base === a ? b : a, venue: 'v3', base, block: l.blockNumber!, id: lc(l.args.pool!), fee: Number(l.args.fee), hooks: ZERO_ADDR });
  }
  if (v4) {
    const v4Logs = await rc.client.getLogs({ address: v4.poolManager, event: V4_INITIALIZE, fromBlock, toBlock }).catch(() => []);
    for (const l of v4Logs) {
      const a = lc(l.args.currency0!), b = lc(l.args.currency1!);
      const base = bases.has(a) ? a : bases.has(b) ? b : null;
      if (!base) continue;
      // Trap pools (LP fee > 10%) are never listed; unknown hooks are listed but will not route.
      if (!v4PoolAllowed(rc.chain.id, { fee: Number(l.args.fee), hooks: lc(l.args.hooks!) }).ok && Number(l.args.fee) > 100_000) continue;
      rows.push({ token: base === a ? b : a, venue: 'v4', base, block: l.blockNumber!, id: l.args.id!, fee: Number(l.args.fee), hooks: lc(l.args.hooks!) });
    }
  }
  rows.sort((x, y) => (x.block > y.block ? -1 : 1));
  const seen = new Set<string>();
  const out: RecentPoolToken[] = [];
  for (const r of rows) {
    if (bases.has(r.token) || seen.has(r.token)) continue;
    seen.add(r.token);
    out.push(r);
    if (out.length >= (opts.limit ?? 50)) break;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ quoting

type LegOption =
  | { kind: 'v3'; tokens: Address[]; fees: number[]; label: string }
  | { kind: 'v4'; key: V4PoolKey; tokenIn: Address; tokenOut: Address; label: string }
  | { kind: 'v2'; path: Address[]; label: string }
  | { kind: 'curve'; curve: Address; tokenIn: Address; tokenOut: Address; buy: boolean; label: string };

export interface AnyTokenQuoteRequest {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps: number;
  /** Live fee rate (adapter.currentFeeBps). Defaults to the approved starting values by stable set. */
  feeBps?: number;
  feeAssets?: readonly Address[];
  stableAssets?: readonly Address[];
  blockNumber?: bigint;
  /** OmegaPonsV2Venue address (defaults to PONS_V2_VENUE_DEPLOYMENTS; none = curve routes are quoted but not executable). */
  ponsV2Venue?: Address;
}

export interface AnyTokenRoute {
  legs: UniversalLeg[];
  legLabels: string[];
  feeSide: UniversalFeeSide;
  feeToken: Address;
  feeBps: number;
  /** Estimated Omega fee in feeToken base units (exact for input-side fees). */
  feeAmount: bigint;
  /** Net amount the recipient is expected to receive (before transfer taxes). */
  expectedOut: bigint;
  minAmountOut: bigint;
  blockNumber: bigint;
  /** All v3: can also run directly on SwapRouter02 without the Omega adapter (no Omega fee). */
  v3Only: boolean;
  /** The merged packed v3 path when v3Only (for direct SwapRouter02.exactInput). */
  directV3Path?: Hex;
  candidatesTried: number;
  /** Venues the chosen route touches. */
  venues: ('uniswap-v2' | 'uniswap-v3' | 'uniswap-v4' | 'uniswap-v4-hook' | 'pons-curve')[];
  /** Every contract on the route is known and deployed (false e.g. when the Pons venue is not deployed yet). */
  executable: boolean;
  /**
   * Price impact of this amount in bps: how much worse the route's rate is than its rate for a very small trade
   * (1/1000 of the amount, the pools' current price in practice), Omega fee excluded. null = could not be measured.
   */
  priceImpactBps: number | null;
}

export class NoRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoRouteError';
  }
}

async function quoteLeg(rc: ReadClient, o: LegOption, amountIn: bigint, blockNumber: bigint): Promise<bigint | null> {
  if (amountIn <= 0n) return null;
  if (o.kind === 'v2') return quoteV2Path(rc, o.path, amountIn, blockNumber).catch(() => null);
  if (o.kind === 'curve') {
    const venue = PONS_V2_VENUE_DEPLOYMENTS[rc.chain.id];
    const l = await readPonsV2Launch(rc, o.buy ? o.tokenOut : o.tokenIn, { blockNumber, ...(venue ? { snipeRecipient: venue } : {}) }).catch(() => null);
    if (!l || l.stack !== 'v2' || ponsCurveBlocker(l)) return null;
    return o.buy ? ponsCurveBuyOut(l, amountIn) : ponsCurveSellOut(l, amountIn);
  }
  if (o.kind === 'v3') {
    const d = UNISWAP_V3_DEPLOYMENTS[rc.chain.id]!;
    try {
      const r = await rc.client.call({ to: d.quoterV2, data: encodeFunctionData({ abi: QUOTER_V2_PATH_ABI, functionName: 'quoteExactInput', args: [encodeV3Path(o.tokens, o.fees), amountIn] }), blockNumber });
      return r.data ? decodeFunctionResult({ abi: QUOTER_V2_PATH_ABI, functionName: 'quoteExactInput', data: r.data })[0] : null;
    } catch {
      return null;
    }
  }
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  if (!v4 || amountIn >= 1n << 128n) return null;
  const weth = lc(v4.weth);
  const cIn = lc(o.key.currency0) === ZERO_ADDR && lc(o.tokenIn) === weth ? ZERO_ADDR : lc(o.tokenIn);
  const zeroForOne = cIn === lc(o.key.currency0);
  try {
    const r = await rc.client.call({ to: v4.quoter, data: encodeFunctionData({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', args: [{ poolKey: { ...o.key, currency0: getAddress(o.key.currency0), currency1: getAddress(o.key.currency1), hooks: getAddress(o.key.hooks) }, zeroForOne, exactAmount: amountIn, hookData: '0x' }] }), blockNumber });
    return r.data ? decodeFunctionResult({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', data: r.data })[0] : null;
  } catch {
    return null;
  }
}

/** Direct single-pool options x -> y (v3 tiers with a pool, v4 hookless pools that exist). */
/**
 * Which pools exist between two tokens changes rarely (a new pool, a curve that graduates), so the list is kept per
 * client for OPTIONS_TTL_MS: a price refresh every few seconds then re-quotes the known pools instead of searching all
 * venues again (about 25 fewer reads per refresh). Every quote still reads amounts at the pinned block, and a pool that
 * stopped working simply quotes nothing.
 */
const OPTIONS_TTL_MS = 60_000;
const OPTIONS_CACHE = new WeakMap<object, Map<string, { at: number; p: Promise<LegOption[]> }>>();

async function directOptions(rc: ReadClient, x: Address, y: Address, blockNumber: bigint): Promise<LegOption[]> {
  let m = OPTIONS_CACHE.get(rc.client);
  if (!m) OPTIONS_CACHE.set(rc.client, (m = new Map()));
  const key = `${lc(x)}>${lc(y)}`;
  const hit = m.get(key);
  if (hit && Date.now() - hit.at < OPTIONS_TTL_MS) return hit.p;
  const p = findDirectOptions(rc, x, y, blockNumber);
  m.set(key, { at: Date.now(), p });
  p.catch(() => m!.delete(key));
  return p;
}

async function findDirectOptions(rc: ReadClient, x: Address, y: Address, blockNumber: bigint): Promise<LegOption[]> {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id]!;
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
  const opts: LegOption[] = [];
  await Promise.all(
    UNISWAP_V3_FEE_TIERS.map(async (fee) => {
      const pool = lc(await rc.client.readContract({ address: v3.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [getAddress(x), getAddress(y), fee], blockNumber }).catch(() => ZERO_ADDR));
      if (pool !== ZERO_ADDR) opts.push({ kind: 'v3', tokens: [x, y], fees: [fee], label: `Uniswap v3 ${fee / 10_000}%` });
    }),
  );
  const side: Promise<unknown>[] = [];
  if (UNISWAP_V2_DEPLOYMENTS[rc.chain.id]) {
    side.push(
      readV2Pair(rc, x, y, blockNumber)
        .then((p) => {
          if (p && p.reserveA > 0n && p.reserveB > 0n) opts.push({ kind: 'v2', path: [x, y], label: 'Uniswap v2 0.3%' });
        })
        .catch(() => undefined),
    );
  }
  if (rc.chain.id === 4663) {
    // Pons v2 bonding curve (token not yet on Uniswap). Pair asset ETH is routed as WETH.
    const weth = lc(v3.weth);
    for (const [launch, other, buy] of [[y, x, true], [x, y, false]] as const) {
      side.push(
        readPonsV2Launch(rc, launch, { blockNumber })
          .then((l) => {
            if (l && l.stack === 'v2' && l.phase === 'curve' && (l.pairToken === ZERO_ADDR ? weth : l.pairToken) === other) {
              opts.push({ kind: 'curve', curve: l.curve, tokenIn: x, tokenOut: y, buy, label: 'Pons bonding curve' });
            }
          })
          .catch(() => undefined),
      );
    }
  }
  if (v4) {
    const weth = lc(v4.weth);
    const pairs: [Address, Address][] = [[x, y]];
    if (x === weth) pairs.push([ZERO_ADDR, y]);
    if (y === weth) pairs.push([x, ZERO_ADDR]);
    await Promise.all(
      pairs.flatMap(([a, b]) =>
        V4_POOL_PARAMS.map(async (p) => {
          const [c0, c1] = sortCurrencies(a, b);
          const key: V4PoolKey = { currency0: c0, currency1: c1, fee: p.fee, tickSpacing: p.tickSpacing, hooks: ZERO_ADDR };
          const slot0 = await rc.client.readContract({ address: v4.stateView, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [v4PoolId(key)], blockNumber }).catch(() => null);
          if (slot0 && slot0[0] !== 0n) opts.push({ kind: 'v4', key, tokenIn: x, tokenOut: y, label: `Uniswap v4 ${a === ZERO_ADDR || b === ZERO_ADDR ? 'ETH' : ''} ${p.fee / 10_000}%`.replace(/\s+/g, ' ') });
        }),
      ),
    );
    // Pons pools (approved hooks only): v3 launches (hook from the v3 factory) and graduated v2 launches.
    if (rc.chain.id === 4663) {
      const hooks = new Set<Address>([PONS_4663.v2Hook]);
      for (const h of await Promise.all([x, y].map((t) => ponsV3HookOf(rc, t, blockNumber)))) if (h) hooks.add(h);
      await Promise.all(
        pairs.flatMap(([a, b]) =>
          [...hooks].filter((h) => !!APPROVED_V4_HOOKS[rc.chain.id]?.[h]).map(async (h) => {
            const [c0, c1] = sortCurrencies(a, b);
            const key: V4PoolKey = { currency0: c0, currency1: c1, fee: PONS_POOL_PARAMS.fee, tickSpacing: PONS_POOL_PARAMS.tickSpacing, hooks: h };
            const slot0 = await rc.client.readContract({ address: v4.stateView, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [v4PoolId(key)], blockNumber }).catch(() => null);
            if (slot0 && slot0[0] !== 0n) opts.push({ kind: 'v4', key, tokenIn: x, tokenOut: y, label: `Uniswap v4 (${APPROVED_V4_HOOKS[rc.chain.id]![h]} pool)` });
          }),
        ),
      );
    }
  }
  await Promise.all(side);
  return opts;
}

async function bestDirect(rc: ReadClient, x: Address, y: Address, amountIn: bigint, blockNumber: bigint, tried: { n: number }): Promise<{ opt: LegOption; out: bigint } | null> {
  const opts = await directOptions(rc, x, y, blockNumber);
  const quoted = await Promise.all(opts.map(async (o) => ({ opt: o, out: await quoteLeg(rc, o, amountIn, blockNumber) })));
  tried.n += opts.length;
  let best: { opt: LegOption; out: bigint } | null = null;
  for (const q of quoted) if (q.out !== null && q.out > 0n && (!best || q.out > best.out)) best = { opt: q.opt, out: q.out };
  return best;
}

function toLeg(rc: ReadClient, o: LegOption, ponsVenue?: Address): UniversalLeg {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id]!;
  if (o.kind === 'v3') return v3Leg(v3.swapRouter02, o.tokens, o.fees);
  if (o.kind === 'v2') return v2Leg(UNISWAP_V2_DEPLOYMENTS[rc.chain.id]!.factory, o.path);
  if (o.kind === 'curve') return ponsCurveLeg(ponsVenue ?? ZERO_ADDR, o.curve, o.tokenIn, o.tokenOut);
  const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id]!;
  return v4Leg(v4.poolManager, o.key, o.tokenIn, o.tokenOut, v4.weth);
}

async function quoteLegs(rc: ReadClient, legs: readonly LegOption[], amountIn: bigint, blockNumber: bigint): Promise<bigint | null> {
  let amt: bigint | null = amountIn;
  for (const o of legs) {
    amt = await quoteLeg(rc, o, amt, blockNumber);
    if (!amt || amt <= 0n) return null;
  }
  return amt;
}

/** Execution rate vs the rate of a tiny trade along the same legs (see AnyTokenRoute.priceImpactBps). */
export function impactBpsFrom(amountIn: bigint, out: bigint, probeIn: bigint, probeOut: bigint): number | null {
  if (amountIn <= 0n || out <= 0n || probeIn <= 0n || probeOut <= 0n) return null;
  const ratio = (out * probeIn * 10_000n) / (probeOut * amountIn);
  const bps = 10_000n - ratio;
  return Number(bps < 0n ? 0n : bps > 10_000n ? 10_000n : bps);
}

async function measureImpact(rc: ReadClient, legs: readonly LegOption[], amountIn: bigint, blockNumber: bigint): Promise<number | null> {
  const full = await quoteLegs(rc, legs, amountIn, blockNumber);
  if (!full) return null;
  for (const div of [1000n, 100n]) {
    const probe = amountIn / div;
    if (probe <= 0n) continue;
    const out = await quoteLegs(rc, legs, probe, blockNumber);
    // Too few output units to compare reliably: try a larger probe.
    if (out && out >= 10_000n) return impactBpsFrom(amountIn, full, probe, out);
  }
  return null;
}

/** Default fee rate by the approved starting values, when the adapter (which reads the governed config) is not live. */
export function defaultUniversalFeeBps(chainId: number, tokenIn: Address, tokenOut: Address, stableAssets?: readonly Address[]): number {
  const st = new Set((stableAssets ?? DEFAULT_STABLE_ASSETS[chainId] ?? []).map(lc));
  return st.has(lc(tokenIn)) && st.has(lc(tokenOut)) ? UNIVERSAL_DEFAULT_FEES.stableBps : UNIVERSAL_DEFAULT_FEES.standardBps;
}

/**
 * Best exact-input route for any pair, respecting the adapter's fee placement. Candidates:
 *  - one leg: best direct pool (v3 any tier, v4 hookless incl. native ETH) — when an end is a fee asset;
 *  - one v3 leg through a base (x → base → y), as a single multi-hop path — when an end is a fee asset;
 *  - two legs meeting in a fee asset (x → F, fee, F → y), each leg the best direct pool.
 */
export async function quoteAnyTokenRoute(rc: ReadClient, req: AnyTokenQuoteRequest): Promise<AnyTokenRoute> {
  const chainId = rc.chain.id;
  if (!UNISWAP_V3_DEPLOYMENTS[chainId]) throw new Error(`no Uniswap deployment known for chain ${chainId}`);
  const x = lc(req.tokenIn), y = lc(req.tokenOut);
  if (x === y) throw new Error('Pick two different tokens.');
  if (req.amountIn <= 0n) throw new Error('Amount must be more than 0.');
  const blockNumber = req.blockNumber ?? (await rc.client.getBlockNumber());
  const feeAssets = (req.feeAssets ?? DEFAULT_FEE_ASSETS[chainId] ?? []).map(lc);
  const isFee = (t: Address) => feeAssets.includes(lc(t));
  const feeBps = req.feeBps ?? defaultUniversalFeeBps(chainId, x, y, req.stableAssets);
  const tried = { n: 0 };
  type Cand = { legs: LegOption[]; out: bigint; side: UniversalFeeSide; feeToken: Address; feeAmount: bigint };
  const cands: Cand[] = [];
  const endSide = universalFeeSide(x, null, y, isFee);

  if (endSide) {
    const inAmt = endSide.side === 'input' ? req.amountIn - universalFee(req.amountIn, feeBps) : req.amountIn;
    const net = (gross: bigint) => (endSide.side === 'output' ? gross - universalFee(gross, feeBps) : gross);
    const fa = (gross: bigint) => (endSide.side === 'input' ? universalFee(req.amountIn, feeBps) : universalFee(gross, feeBps));
    const d = await bestDirect(rc, x, y, inAmt, blockNumber, tried);
    if (d) cands.push({ legs: [d.opt], out: net(d.out), side: endSide.side, feeToken: endSide.feeToken, feeAmount: fa(d.out) });
    // one v3 multi-hop leg through each base
    for (const b of feeAssets) {
      if (b === x || b === y) continue;
      const [h0, h1] = await Promise.all([directOptions(rc, x, b, blockNumber), directOptions(rc, b, y, blockNumber)]);
      const f0 = h0.filter((o): o is Extract<LegOption, { kind: 'v3' }> => o.kind === 'v3');
      const f1 = h1.filter((o): o is Extract<LegOption, { kind: 'v3' }> => o.kind === 'v3');
      const combos = f0.flatMap((a) => f1.map((c) => ({ kind: 'v3' as const, tokens: [x, b, y], fees: [a.fees[0]!, c.fees[0]!], label: `Uniswap v3 via ${feeAssetSymbol(chainId, b)}` })));
      tried.n += combos.length;
      const qs = await Promise.all(combos.map(async (o) => ({ o, out: await quoteLeg(rc, o, inAmt, blockNumber) })));
      for (const q of qs) if (q.out) cands.push({ legs: [q.o], out: net(q.out), side: endSide.side, feeToken: endSide.feeToken, feeAmount: fa(q.out) });
    }
  }
  // two legs meeting in a fee asset (needed when neither end is a fee asset; also tried otherwise, e.g. v4 + v3)
  for (const m of feeAssets) {
    if (m === x || m === y) continue;
    const side = universalFeeSide(x, m, y, isFee)!;
    const in0 = side.side === 'input' ? req.amountIn - universalFee(req.amountIn, feeBps) : req.amountIn;
    const l0 = await bestDirect(rc, x, m, in0, blockNumber, tried);
    if (!l0) continue;
    const midFee = side.side === 'middle' ? universalFee(l0.out, feeBps) : 0n;
    const l1 = await bestDirect(rc, m, y, l0.out - midFee, blockNumber, tried);
    if (!l1) continue;
    const outFee = side.side === 'output' ? universalFee(l1.out, feeBps) : 0n;
    const feeAmount = side.side === 'input' ? universalFee(req.amountIn, feeBps) : side.side === 'middle' ? midFee : outFee;
    cands.push({ legs: [l0.opt, l1.opt], out: l1.out - outFee, side: side.side, feeToken: side.feeToken, feeAmount });
  }
  if (cands.length === 0) {
    throw new NoRouteError(endSide || feeAssets.length ? 'No pool can fill this amount for this pair. Try another amount or another token.' : 'No route through ETH or USDG exists for this pair.');
  }
  const best = cands.reduce((a, b) => (b.out > a.out ? b : a));
  const ponsVenue = req.ponsV2Venue ?? PONS_V2_VENUE_DEPLOYMENTS[chainId];
  const legs = best.legs.map((o) => toLeg(rc, o, ponsVenue));
  const venues = best.legs.map((o) => (o.kind === 'v2' ? 'uniswap-v2' : o.kind === 'v3' ? 'uniswap-v3' : o.kind === 'curve' ? 'pons-curve' : BigInt(o.key.hooks) === 0n ? 'uniswap-v4' : 'uniswap-v4-hook') as AnyTokenRoute['venues'][number]);
  const priceImpactBps = await measureImpact(rc, best.legs, req.amountIn, blockNumber).catch(() => null);
  const v3Only = best.legs.every((o) => o.kind === 'v3');
  let directV3Path: Hex | undefined;
  if (v3Only) {
    const tokens: Address[] = [];
    const fees: number[] = [];
    best.legs.forEach((o, i) => {
      if (o.kind !== 'v3') return;
      tokens.push(...(i === 0 ? o.tokens : o.tokens.slice(1)));
      fees.push(...o.fees);
    });
    if (fees.length <= 4) directV3Path = encodeV3Path(tokens, fees);
  }
  return {
    legs,
    legLabels: best.legs.map((o) => o.label),
    feeSide: best.side,
    feeToken: best.feeToken,
    feeBps,
    feeAmount: best.feeAmount,
    expectedOut: best.out,
    minAmountOut: minimumReceived(best.out, req.slippageBps),
    blockNumber,
    v3Only,
    ...(directV3Path ? { directV3Path } : {}),
    candidatesTried: tried.n,
    venues,
    executable: legs.every((l) => BigInt(l.venue) !== 0n),
    priceImpactBps,
  };
}

/** Assemble the adapter quote struct from a route. `deadline` in unix seconds. */
export function toUniversalQuoteStruct(r: AnyTokenRoute, i: { user: Address; recipient: Address; tokenIn: Address; tokenOut: Address; amountIn: bigint; nonce: bigint; deadline: bigint }): UniversalSwapQuoteStruct {
  return { user: i.user, tokenIn: lc(i.tokenIn), tokenOut: lc(i.tokenOut), amountIn: i.amountIn, legs: r.legs, feeToken: r.feeToken, feeBps: r.feeBps, minAmountOut: r.minAmountOut, recipient: i.recipient, nonce: i.nonce, deadline: i.deadline };
}
