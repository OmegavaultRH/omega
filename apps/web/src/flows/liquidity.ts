/**
 * Liquidity (brief §13.4): read-only Uniswap v3 positions for a connected or watched address through the verified
 * NonfungiblePositionManager on Robinhood Chain. Add/remove are designed and reviewable only.
 */
import { getAddress, parseAbi } from 'viem';
import { FACTORY_ABI, POOL_ABI, readErc20Metadata, UNISWAP_V3_DEPLOYMENTS, type ReadClient } from '@omega/chain';
import { TOKENS_4663 } from './tokens.ts';
import type { Fresh } from '../data/queryCache.ts';

export const NPM_4663 = '0x73991a25c818bf1f1128deaab1492d45638de0d3' as const;

/**
 * What "protected" means for liquidity in OMEGA — precisely, and nothing more:
 * a Uniswap v3 position NFT that is held by an OMEGA vault, so that removing liquidity, collecting fees or
 * transferring the position requires the vault's post-quantum device authorization (ML-DSA-65) instead of an
 * ordinary wallet key. It does NOT protect against impermanent loss, price moves, MEV/sandwiching, pool or DEX
 * contract bugs, or malicious tokens, and it does not hide the position (it stays public on chain).
 * Vaults are live on Robinhood Chain (2026-12-15); signing LP_WITHDRAW from the app is not offered yet.
 */
export const PROTECTED_DEFINITION = [
  'A protected position is a Uniswap pool position kept inside your OMEGA vault.',
  'Then only your vault’s device key can take money out, collect fees or move it, an ordinary wallet key can’t. (Post-quantum device authorization.)',
  'It does not protect you from losing value when prices move (impermanent loss), from trading bots (MEV), from bugs in the pool, or from scam tokens.',
  'It does not hide anything: who owns it, the amounts and the fees stay public.',
  'Vaults are live on Robinhood Chain. Taking a position out of a vault from this app is launching soon: today the app shows exactly what your device key would approve, but does not send it.',
  'Taking a position out (LP_WITHDRAW, vault action type 10) has been tested on a copy of Robinhood Chain.',
] as const;

export const NPM_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
]);

export interface TokenMeta {
  address: `0x${string}`;
  symbol: string;
  decimals: number | null;
  verified: boolean;
}

export interface Position {
  tokenId: bigint;
  token0: TokenMeta;
  token1: TokenMeta;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  /** Fees owed as of the last on-chain checkpoint; fees accrued since then are not included. */
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  pool: `0x${string}` | null;
  currentTick: number | null;
  status: 'in_range' | 'out_of_range' | 'closed' | 'unknown';
  /** Held by an OMEGA vault (never true today). */
  protected: false;
}

export interface PositionsRead {
  owner: `0x${string}`;
  total: bigint;
  positions: Position[];
  /** More positions exist than were read. */
  truncated: boolean;
  block: bigint;
}

export const MAX_POSITIONS = 20;

export function rangeStatus(liquidity: bigint, tick: number | null, lower: number, upper: number): Position['status'] {
  if (liquidity === 0n) return 'closed';
  if (tick === null) return 'unknown';
  return tick >= lower && tick < upper ? 'in_range' : 'out_of_range';
}

async function tokenMeta(rc: ReadClient, address: `0x${string}`, block: bigint, cache: Map<string, TokenMeta>): Promise<TokenMeta> {
  const a = address.toLowerCase() as `0x${string}`;
  const hit = cache.get(a);
  if (hit) return hit;
  const reg = TOKENS_4663.find((t) => t.address === a);
  let m: TokenMeta;
  if (reg) m = { address: a, symbol: reg.symbol, decimals: reg.decimals, verified: true };
  else {
    const md = await readErc20Metadata(rc, a, block).catch(() => null);
    m = { address: a, symbol: md?.symbol ?? 'UNKNOWN', decimals: md?.decimals ?? null, verified: false };
  }
  cache.set(a, m);
  return m;
}

export async function readPositions(rc: ReadClient, owner: `0x${string}`): Promise<Fresh<PositionsRead>> {
  const block = await rc.client.getBlockNumber();
  const o = getAddress(owner);
  const total = await rc.client.readContract({ address: NPM_4663, abi: NPM_ABI, functionName: 'balanceOf', args: [o], blockNumber: block });
  const n = total > BigInt(MAX_POSITIONS) ? MAX_POSITIONS : Number(total);
  const ids = await Promise.all(Array.from({ length: n }, (_, i) => rc.client.readContract({ address: NPM_4663, abi: NPM_ABI, functionName: 'tokenOfOwnerByIndex', args: [o, BigInt(i)], blockNumber: block })));
  const metaCache = new Map<string, TokenMeta>();
  const d = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  const positions: Position[] = [];
  for (const tokenId of ids) {
    const p = await rc.client.readContract({ address: NPM_4663, abi: NPM_ABI, functionName: 'positions', args: [tokenId], blockNumber: block });
    const [, , token0, token1, fee, tickLower, tickUpper, liquidity, , , owed0, owed1] = p;
    const [m0, m1] = await Promise.all([tokenMeta(rc, token0, block, metaCache), tokenMeta(rc, token1, block, metaCache)]);
    let pool: `0x${string}` | null = null;
    let currentTick: number | null = null;
    if (d) {
      try {
        pool = (await rc.client.readContract({ address: d.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [token0, token1, fee], blockNumber: block })).toLowerCase() as `0x${string}`;
        const s0 = await rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0', blockNumber: block });
        currentTick = Number(s0[1]);
      } catch {
        /* pool read failed: status unknown */
      }
    }
    positions.push({ tokenId, token0: m0, token1: m1, fee: Number(fee), tickLower: Number(tickLower), tickUpper: Number(tickUpper), liquidity, tokensOwed0: owed0, tokensOwed1: owed1, pool, currentTick, status: rangeStatus(liquidity, currentTick, Number(tickLower), Number(tickUpper)), protected: false });
  }
  return { data: { owner: owner.toLowerCase() as `0x${string}`, total, positions, truncated: total > BigInt(n), block }, source: rc.provider, block };
}

/** Design-only description of the remove-liquidity transaction (not built: minimums need fresh pool math). */
export function removeLiquidityDesign(p: Position, recipient: string): { step: string; fields: [string, string][] }[] {
  return [
    { step: 'decreaseLiquidity', fields: [['tokenId', p.tokenId.toString()], ['liquidity', p.liquidity.toString()], ['amount0Min', 'computed from a fresh pool read at review time'], ['amount1Min', 'computed from a fresh pool read at review time'], ['deadline', 'review time + 10 min']] },
    { step: 'collect', fields: [['tokenId', p.tokenId.toString()], ['recipient', recipient], ['amount0Max', 'uint128 max (collect everything owed)'], ['amount1Max', 'uint128 max']] },
    { step: 'target', fields: [['contract', `NonfungiblePositionManager ${NPM_4663}`], ['call', 'multicall([decreaseLiquidity, collect])'], ['value', '0']] },
  ];
}
