/**
 * Launchpads and extra venues on Robinhood Chain (4663) for the any-token swap: Uniswap v2, Pons v2 bonding curves,
 * Pons v2/v3 v4 hooks. Addresses and behaviour come from docs/research/tokens-and-launchpads-4663.md (Pons docs +
 * on-chain checks, 2026-12-14). Read-only helpers; nothing here signs or sends.
 *
 * Policy (mirrors OmegaUniversalSwapAdapter):
 *  - v4 pools: hookless, or a hook on APPROVED_V4_HOOKS (the two Pons hooks). Static LP fee above 10% is refused
 *    (trap pools with 75–88% fees exist); a dynamic fee only with an approved hook.
 *  - Pons v2 curve: only the ACTIVE v2 factory's launches, phase 0, not ready to graduate, no snipe tax. The Omega
 *    fee is a separate transfer (WETH / pair token) taken by the adapter, like any other route.
 */
import { getAddress, parseAbi, type Address } from 'viem';
import type { ReadClient } from './read.ts';
import { omegaDeploymentMap } from './deployments.ts';

const lc = (a: string) => a.toLowerCase() as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;

export const UNISWAP_V2_DEPLOYMENTS: Readonly<Record<number, { factory: Address }>> = {
  // 165k pairs; on-chain check only (code + allPairsLength + feeTo). Not in docs/chain-support-matrix.md yet.
  4663: { factory: '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f' },
  // Base mainnet: Uniswap's v2 deployment page (docs.uniswap.org/contracts/v2/reference/smart-contracts/v2-deployments),
  // code checked on chain 2026-12-21; the v2 venue of the Omega swap router on Base (contracts/deploy/base.config.json).
  8453: { factory: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6' },
  // Arbitrum One, OP Mainnet, Unichain: the v2 venues pinned (codehash read on chain) in contracts/deploy/<chain>.config.json.
  42161: { factory: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9' },
  10: { factory: '0x0c3c1c532f1e39edf36be9fe0be1410313e074bf' },
  130: { factory: '0x1f98400000000000000000000000000000000002' },
};

export const PONS_4663 = {
  v2Factory: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e' as Address,
  v2Hook: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044' as Address,
  v3Factory: '0x134216de473810945cd63d6c874e7a5c42e64ced' as Address,
  v3Hook: '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc' as Address,
  /** Older v2 stacks (launches off). Their curves are not supported by the Omega venue. */
  oldV2Factories: ['0x7e1eabd52ae29598e6483f72dcf1a70b14284db8', '0xd3c2280f23d813be8f9a6b5452753efff7799fd7'] as Address[],
  /** Permanent liquidity lockers (no release function per Pons docs). */
  lockers: ['0x736d76699c26d0d966744cae304c000d471f7f35', '0x267444d099b10fb5ed7c3cc7b7c767adca574952', '0xa147624fd91da5586ed01506ddf598888e7a4631'] as Address[],
} as const;

/** v4 hooks the adapter may be configured to allow (KIND_V4_HOOK). Everything else is refused. */
export const APPROVED_V4_HOOKS: Readonly<Record<number, Readonly<Record<string, string>>>> = {
  4663: { [PONS_4663.v2Hook]: 'Pons v2 (graduated)', [PONS_4663.v3Hook]: 'Pons v3' },
  // Base: no Pons and no approved hook; only hookless v4 pools.
  8453: {},
};
/** Pons pools: LP fee 0, tick spacing 200 (the hook takes 1% + creator tax through return deltas). */
export const PONS_POOL_PARAMS = { fee: 0, tickSpacing: 200 } as const;

export const MAX_V4_LP_FEE = 100_000; // 10%
export const V4_DYNAMIC_FEE_FLAG = 0x800000;

/** Same rule as the adapter's `_validateV4Hops`. */
export function v4PoolAllowed(chainId: number, key: { fee: number; hooks: Address }): { ok: true } | { ok: false; reason: 'fee_too_high' | 'unknown_hook' } {
  const hook = lc(key.hooks);
  const approved = hook === ZERO || !!APPROVED_V4_HOOKS[chainId]?.[hook];
  if (!approved) return { ok: false, reason: 'unknown_hook' };
  if (key.fee === V4_DYNAMIC_FEE_FLAG ? hook === ZERO : key.fee > MAX_V4_LP_FEE) return { ok: false, reason: 'fee_too_high' };
  return { ok: true };
}

/**
 * The OmegaPonsV2Venue that curve routes use per chain. A venue answers only the contract it was made for, so when the
 * swap router add-on is deployed this is the router's own venue (`swapRouterPonsV2Venue`), else the core adapter's
 * (`ponsV2Venue`). EMPTY: not deployed.
 */
export const PONS_V2_VENUE_DEPLOYMENTS: Readonly<Record<number, Address>> = { ...omegaDeploymentMap('ponsV2Venue'), ...omegaDeploymentMap('swapRouterPonsV2Venue') };

export const UNISWAP_V2_ABI = parseAbi([
  'function getPair(address, address) view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
]);

const PONS_FACTORY_ABI = parseAbi([
  'function getLaunchedToken(address token) view returns ((address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint24 poolFee, int24 tickSpacing, uint256 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, uint256 sweptAt, bool exists))',
  'function hookOf(address token) view returns (address)',
]);
const PONS_CURVE_ABI = parseAbi([
  'function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)',
  'function sellableTokens() view returns (uint256)',
  'function feeBps() view returns (uint256)',
  'function creatorTaxBps() view returns (uint256)',
  'function currentSnipeTaxBps(address recipient) view returns (uint256)',
  'function readyToGraduate() view returns (bool)',
  'function graduationThreshold() view returns (uint256)',
  'function realQuoteReserve() view returns (uint256)',
]);

// ------------------------------------------------------------------------------------------------ Uniswap v2

export function v2AmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  return (amountIn * 997n * reserveOut) / (reserveIn * 1000n + amountIn * 997n);
}

export async function readV2Pair(rc: ReadClient, a: Address, b: Address, blockNumber?: bigint): Promise<{ pair: Address; reserveA: bigint; reserveB: bigint } | null> {
  const d = UNISWAP_V2_DEPLOYMENTS[rc.chain.id];
  if (!d) return null;
  const pair = lc(await rc.client.readContract({ address: d.factory, abi: UNISWAP_V2_ABI, functionName: 'getPair', args: [getAddress(a), getAddress(b)], ...(blockNumber ? { blockNumber } : {}) }).catch(() => ZERO));
  if (pair === ZERO) return null;
  const [r, t0] = await Promise.all([
    rc.client.readContract({ address: pair, abi: UNISWAP_V2_ABI, functionName: 'getReserves', ...(blockNumber ? { blockNumber } : {}) }),
    rc.client.readContract({ address: pair, abi: UNISWAP_V2_ABI, functionName: 'token0', ...(blockNumber ? { blockNumber } : {}) }),
  ]);
  const aIs0 = lc(t0) === lc(a);
  return { pair, reserveA: aIs0 ? r[0] : r[1], reserveB: aIs0 ? r[1] : r[0] };
}

/** Quote along a v2 path with the 0.30% formula (standard tokens; a taxed token delivers less). */
export async function quoteV2Path(rc: ReadClient, path: readonly Address[], amountIn: bigint, blockNumber?: bigint): Promise<bigint | null> {
  let amt = amountIn;
  for (let i = 0; i + 1 < path.length; i++) {
    const p = await readV2Pair(rc, path[i]!, path[i + 1]!, blockNumber).catch(() => null);
    if (!p) return null;
    amt = v2AmountOut(amt, p.reserveA, p.reserveB);
    if (amt <= 0n) return null;
  }
  return amt;
}

// ------------------------------------------------------------------------------------------------ Pons

export type PonsPhase = 'curve' | 'swept' | 'pool' | 'rescued';
const PHASES: PonsPhase[] = ['curve', 'swept', 'pool', 'rescued'];

export interface PonsV2Launch {
  stack: 'v2';
  token: Address;
  curve: Address;
  /** address(0) = native ETH (the adapter routes it as WETH). */
  pairToken: Address;
  phase: PonsPhase;
  creatorTaxBps: number;
  feeBps: number;
  readyToGraduate: boolean;
  /** Snipe tax a buy would pay right now (keyed on the recipient; read for the venue address when known). */
  snipeTaxBps: number;
  quoteReserve: bigint;
  tokenReserve: bigint;
  sellableTokens: bigint;
  graduationThreshold: bigint;
  realQuoteReserve: bigint;
}

/** Pons v2 launch on the ACTIVE v2 factory, or null. Older stacks are reported as `{ stack: 'old-v2' }`. */
export async function readPonsV2Launch(rc: ReadClient, token: Address, opts: { snipeRecipient?: Address; blockNumber?: bigint } = {}): Promise<PonsV2Launch | { stack: 'old-v2'; factory: Address } | null> {
  if (rc.chain.id !== 4663) return null;
  const bn = opts.blockNumber ? { blockNumber: opts.blockNumber } : {};
  const l = await rc.client.readContract({ address: PONS_4663.v2Factory, abi: PONS_FACTORY_ABI, functionName: 'getLaunchedToken', args: [getAddress(token)], ...bn }).catch(() => null);
  if (!l || !l.exists || lc(l.token) !== lc(token)) {
    for (const f of PONS_4663.oldV2Factories) {
      const o = await rc.client.readContract({ address: f, abi: PONS_FACTORY_ABI, functionName: 'getLaunchedToken', args: [getAddress(token)], ...bn }).catch(() => null);
      if (o?.exists && lc(o.token) === lc(token)) return { stack: 'old-v2', factory: f };
    }
    return null;
  }
  const curve = lc(l.curve);
  const r = <T>(fn: string, args: unknown[] = []) => rc.client.readContract({ address: curve, abi: PONS_CURVE_ABI, functionName: fn as never, args: args as never, ...bn }) as Promise<T>;
  const [res, sellable, feeBps, ready, snipe, threshold, real] = await Promise.all([
    r<readonly [bigint, bigint]>('getReserves'),
    r<bigint>('sellableTokens').catch(() => 0n),
    r<bigint>('feeBps').catch(() => 100n),
    r<boolean>('readyToGraduate').catch(() => true),
    r<bigint>('currentSnipeTaxBps', [getAddress(opts.snipeRecipient ?? '0x00000000000000000000000000000000000c0de1')]).catch(() => 10_000n),
    r<bigint>('graduationThreshold').catch(() => l.graduationThreshold),
    r<bigint>('realQuoteReserve').catch(() => 0n),
  ]);
  return {
    stack: 'v2',
    token: lc(token),
    curve,
    pairToken: lc(l.pairToken),
    phase: PHASES[l.phase] ?? 'rescued',
    creatorTaxBps: Number(l.creatorTaxBps),
    feeBps: Number(feeBps),
    readyToGraduate: ready,
    snipeTaxBps: Number(snipe),
    quoteReserve: res[0],
    tokenReserve: res[1],
    sellableTokens: sellable,
    graduationThreshold: threshold,
    realQuoteReserve: real,
  };
}

/** Pons curve buy: fees (1% + creator tax + snipe tax) off the input, then constant product. Null if it would partially fill. */
export function ponsCurveBuyOut(l: Pick<PonsV2Launch, 'quoteReserve' | 'tokenReserve' | 'feeBps' | 'creatorTaxBps' | 'snipeTaxBps' | 'sellableTokens'>, quoteIn: bigint): bigint | null {
  const fees = BigInt(l.feeBps + l.creatorTaxBps + l.snipeTaxBps);
  const net = quoteIn - (quoteIn * fees) / 10_000n;
  if (net <= 0n) return null;
  const out = (l.tokenReserve * net) / (l.quoteReserve + net);
  if (l.sellableTokens > 0n && out > l.sellableTokens) return null;
  return out;
}

/** Pons curve sell: constant product, then fees (1% + creator tax) off the output. */
export function ponsCurveSellOut(l: Pick<PonsV2Launch, 'quoteReserve' | 'tokenReserve' | 'feeBps' | 'creatorTaxBps'>, tokensIn: bigint): bigint {
  const gross = (l.quoteReserve * tokensIn) / (l.tokenReserve + tokensIn);
  return gross - (gross * BigInt(l.feeBps + l.creatorTaxBps)) / 10_000n;
}

/** Why a Pons v2 curve cannot be traded through Omega right now (null = tradeable). */
export function ponsCurveBlocker(l: PonsV2Launch): string | null {
  if (l.phase !== 'curve') return l.phase === 'pool' ? 'This token has moved to its Uniswap pool.' : 'This token is moving to its Uniswap pool. Try again later.';
  if (l.readyToGraduate) return 'This token is about to move to its Uniswap pool. Selling on the curve is closed until then.';
  if (l.snipeTaxBps > 0) return `This token launched seconds ago and buys pay a ${l.snipeTaxBps / 100}% launch tax. Wait a few seconds.`;
  return null;
}

/** Pons v3 hook for a token (v3 factory `hookOf`), lowercase, or null. */
export async function ponsV3HookOf(rc: ReadClient, token: Address, blockNumber?: bigint): Promise<Address | null> {
  if (rc.chain.id !== 4663) return null;
  const h = await rc.client.readContract({ address: PONS_4663.v3Factory, abi: PONS_FACTORY_ABI, functionName: 'hookOf', args: [getAddress(token)], ...(blockNumber ? { blockNumber } : {}) }).catch(() => null);
  return h && lc(h) !== ZERO ? lc(h) : null;
}
