/**
 * Shared builder for a swap through the live Omega swap contract (OmegaSwapRouter on 4663; on Base once deployed), used by the browser
 * extension and the phone app (the web app has its own copy in apps/web/src/flows/anyToken.ts planOmegaSwap; apps do
 * not import each other). Builds `swap(quote, 0x)` (or `swapToEth(quote)` for plain ETH out) sent by the user
 * themself, then decodes the calldata back and checks it independently (verifyUniversalSwapCall) against what the
 * review shows. Pure; nothing here signs or sends.
 */
import type { Address, Hex } from 'viem';
import {
  APPROVED_V4_HOOKS,
  buildUniversalSwapTx,
  canDeliverEth,
  DEFAULT_FEE_ASSETS,
  isSwapRouter,
  omegaDeployment,
  randomUniversalNonce,
  toUniversalQuoteStruct,
  UNISWAP_V3_DEPLOYMENTS,
  type AnyTokenRoute,
  remoteFeatureDeployed,
} from '@omega/chain';
import { verifyUniversalSwapCall, type UniversalSwapVerification } from './universalSwapVerify.ts';

/**
 * Venues an Omega swap may route through, pinned (same list as the web app): the swap router's constructor venues
 * (contracts/deploy/swaprouter.config.json) plus each Pons v2 curve venue from the deployments file. A route through
 * anything else fails the check.
 */
export const OMEGA_PINNED_VENUES_4663: readonly Address[] = [
  '0xcaf681a66d020601342297493863e78c959e5cb2', // Uniswap v3 SwapRouter02
  '0x8366a39cc670b4001a1121b8f6a443a643e40951', // Uniswap v4 PoolManager
  '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', // Uniswap v2 factory
  '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc', // Pons v3 hook
  '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044', // Pons v2 hook (graduated)
];

/**
 * Base (8453): the swap router's constructor venues in contracts/deploy/base.config.json (Uniswap v3 SwapRouter02,
 * v4 PoolManager, v2 factory; checked against Uniswap's deployment pages and on chain 2026-12-21). No Pons on Base.
 */
export const OMEGA_PINNED_VENUES_8453: readonly Address[] = [
  '0x2626664c2603336e57b271c5c0b26f421741e481', // Uniswap v3 SwapRouter02 (Base)
  '0x498581ff718922c3f8e6a244956af099b2652b2b', // Uniswap v4 PoolManager (Base)
  '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', // Uniswap v2 factory (Base)
];

/**
 * The next networks: each swap router's constructor venues (contracts/deploy/<chain>.config.json swapRouter.venues:
 * Uniswap v3 SwapRouter02, v4 PoolManager, v2 factory; codehashes read on chain 2026-12-21). No Pons. Pinned only once
 * that network's swap router is in its deployments file: before that, nothing routes there.
 */
export const OMEGA_PINNED_VENUES_NEXT: Readonly<Record<number, readonly Address[]>> = {
  42161: ['0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', '0x360e68faccca8ca495c1b759fd9eee466db9fb32', '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9'],
  10: ['0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', '0x9a13f98cb987694c9f086b1f5eb990eea8264ec3', '0x0c3c1c532f1e39edf36be9fe0be1410313e074bf'],
  130: ['0x73855d06de49d0fe4a9c42636ba96c62da12ff9c', '0x1f98400000000000000000000000000000000004', '0x1f98400000000000000000000000000000000002'],
  1: ['0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', '0x000000000004444c5dc75cb358380d2e3de08a90', '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f'],
};

/** The same table under the name the MCP and agent code use. */
export const OMEGA_PINNED_VENUES_REMOTE = OMEGA_PINNED_VENUES_NEXT;

export function omegaPinnedVenues(chainId: number): Address[] {
  if (chainId === 8453) return [...OMEGA_PINNED_VENUES_8453];
  if (OMEGA_PINNED_VENUES_NEXT[chainId]) return remoteFeatureDeployed(chainId, 'swap') ? [...OMEGA_PINNED_VENUES_NEXT[chainId]!] : [];
  if (chainId !== 4663) return [];
  const pons = [omegaDeployment(chainId, 'ponsV2Venue'), omegaDeployment(chainId, 'swapRouterPonsV2Venue')].filter((x): x is Address => !!x).map((x) => x.toLowerCase() as Address);
  return [...new Set([...OMEGA_PINNED_VENUES_4663, ...pons])];
}

export interface OmegaRouterSwapInput {
  chainId: number;
  /** The Omega swap contract (from the deployments file). */
  adapter: Address;
  account: Address;
  /** The route as quoted (with the live Omega fee rate already in it). */
  route: AnyTokenRoute;
  /** 'native' = pay with ETH. */
  tokenIn: Address | 'native';
  /** 'native' = get plain ETH back (swap router only). */
  tokenOut: Address | 'native';
  amountIn: bigint;
  /** Fee rate shown on the review (bps). */
  feeBps: number;
  /** Unix seconds. At most 30 minutes ahead. */
  deadline: bigint;
  nowSeconds: bigint;
  nonce?: bigint;
}

export interface OmegaRouterSwapCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface OmegaRouterSwap {
  tx: { chainId: number; to: Address; data: Hex; value: bigint };
  payWithEth: boolean;
  receiveEth: boolean;
  /** ERC-20 the user must approve (exact amount) to the swap contract, or null when paying with ETH. */
  approveToken: Address | null;
  checks: OmegaRouterSwapCheck[];
  verification: UniversalSwapVerification;
  /** Every check passed. Nothing may be signed otherwise. */
  ok: boolean;
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function buildOmegaRouterSwap(i: OmegaRouterSwapInput): OmegaRouterSwap {
  const d = UNISWAP_V3_DEPLOYMENTS[i.chainId];
  if (!d || omegaPinnedVenues(i.chainId).length === 0) throw new Error(`Omega swaps are not offered on chain ${i.chainId}.`);
  const payWithEth = i.tokenIn === 'native';
  const wantEth = i.tokenOut === 'native';
  if (wantEth && !(isSwapRouter(i.chainId, i.adapter) && canDeliverEth(i.chainId))) throw new Error('Getting plain ETH back is not available on this route. Pick WETH instead.');
  const tIn = (payWithEth ? d.weth : i.tokenIn).toLowerCase() as Address;
  const tOut = (wantEth ? d.weth : i.tokenOut).toLowerCase() as Address;
  const account = i.account.toLowerCase() as Address;
  const struct = toUniversalQuoteStruct(i.route, { user: account, recipient: account, tokenIn: tIn, tokenOut: tOut, amountIn: i.amountIn, nonce: i.nonce ?? randomUniversalNonce(), deadline: i.deadline });
  const feeAssets = (DEFAULT_FEE_ASSETS[i.chainId] ?? []).map((a) => a.toLowerCase());
  const isFeeAsset = (t: Address) => feeAssets.includes(t.toLowerCase());
  const hooks = Object.keys(APPROVED_V4_HOOKS[i.chainId] ?? {}) as Address[];
  const allowedVenues = omegaPinnedVenues(i.chainId);
  const built = buildUniversalSwapTx({ adapter: i.adapter, quote: struct, payWithEth, receiveEth: wantEth, weth: d.weth, nowSeconds: i.nowSeconds, isFeeAsset, approvedHooks: hooks });
  const tx = { chainId: i.chainId, to: built.to.toLowerCase() as Address, data: built.data, value: built.value };
  const v = verifyUniversalSwapCall(tx, { chainId: i.chainId, adapter: i.adapter, user: account, tokenIn: tIn, tokenOut: tOut, amountIn: i.amountIn, minAmountOut: i.route.minAmountOut, feeBps: i.feeBps, payWithEth, receiveEth: wantEth, allowedVenues, approvedHooks: hooks, weth: d.weth, nowSeconds: i.nowSeconds, isFeeAsset });
  const q = v.quote;
  const checks: OmegaRouterSwapCheck[] = [
    { label: 'Calls the Omega swap contract', ok: same(tx.to, i.adapter), detail: tx.to },
    { label: 'You pay and you are the recipient', ok: !!q && same(q.user, account) && same(q.recipient, account), detail: q ? `${q.user} → ${q.recipient}` : 'not decoded' },
    { label: 'Amount in matches the price', ok: q?.amountIn === i.amountIn, detail: `${q?.amountIn ?? '?'} base units` },
    { label: 'You get at least matches the price', ok: !!q && q.minAmountOut === i.route.minAmountOut && i.route.minAmountOut > 0n, detail: `${q?.minAmountOut ?? '?'} base units` },
    { label: 'Omega fee rate matches what you see', ok: !!q && Number(q.feeBps) === i.feeBps, detail: `${q ? Number(q.feeBps) : '?'} bps` },
    { label: 'Sends ETH only when ETH is the input', ok: payWithEth ? tx.value === i.amountIn : tx.value === 0n, detail: `${tx.value} wei` },
    { label: 'Route uses only places the Omega swap contract allows', ok: !!q && q.legs.every((l) => allowedVenues.includes(l.venue.toLowerCase() as Address)), detail: i.route.legLabels.join(' → ') },
    { label: 'Independent check of the whole transaction', ok: v.ok, detail: v.ok ? 'No problems found' : v.problems.join(' ') },
  ];
  return { tx, payWithEth, receiveEth: wantEth, approveToken: payWithEth ? null : tIn, checks, verification: v, ok: checks.every((c) => c.ok) };
}
