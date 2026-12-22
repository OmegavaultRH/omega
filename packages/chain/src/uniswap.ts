/**
 * Uniswap v3 adapter on Robinhood Chain (addresses: docs/chain-support-matrix.md, D + C evidence).
 * - Quotes via QuoterV2.quoteExactInputSingle using eth_call (read-only, never sent).
 * - Builds SwapRouter02 calldata: multicall(deadline, [exactInputSingle]) with recipient = user and an
 *   explicit amountOutMinimum. Approvals are exact-amount, never unlimited.
 * Returns the §13.1 Quote shape (validated by @omega/domain QuoteSchema).
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { QuoteSchema, type Quote, type QuoteInput } from '@omega/domain';
import type { ReadClient } from './read.ts';
import { estimateFees } from './read.ts';

export const UNISWAP_V3_ADAPTER_VERSION = '1.0.0' as const;
export const UNISWAP_V3_FEE_TIERS = [100, 500, 3000, 10000] as const;
export type FeeTier = (typeof UNISWAP_V3_FEE_TIERS)[number];

export const UNISWAP_V3_DEPLOYMENTS: Readonly<Record<number, { factory: `0x${string}`; quoterV2: `0x${string}`; swapRouter02: `0x${string}`; weth: `0x${string}`; positionManager: `0x${string}` }>> = {
  4663: {
    factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
    /** NonfungiblePositionManager: factory() and WETH9() match the two entries here (verified 2026-12-14). */
    positionManager: '0x73991a25c818bf1f1128deaab1492d45638de0d3',
    quoterV2: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
    swapRouter02: '0xcaf681a66d020601342297493863e78c959e5cb2',
    weth: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  },
  /**
   * Base mainnet: Uniswap's v3 deployment page (docs.uniswap.org/contracts/v3/reference/deployments/base-deployments),
   * code present at every address and SwapRouter02.factory() / WETH9() checked on chain 2026-12-21. WETH is the OP Stack
   * predeploy. The same SwapRouter02 is the v3 venue of the Omega swap router on Base (contracts/deploy/base.config.json).
   */
  8453: {
    factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
    positionManager: '0x03a520b32c04bf3beef7beb72e919cf822ed34f1',
    quoterV2: '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a',
    swapRouter02: '0x2626664c2603336e57b271c5c0b26f421741e481',
    weth: '0x4200000000000000000000000000000000000006',
  },
  /**
   * Arbitrum One and OP Mainnet: Uniswap's canonical v3 deployment (the same addresses on both, and on Ethereum; Uniswap's
   * deployment pages). factory() and WETH9() of SwapRouter02, QuoterV2 and the position manager read on each chain
   * 2026-12-22. Ethereum is left out on purpose: it is a parent chain here (bridges, the 2026-12-18 fee contracts), and
   * its Omega core is a later, separate phase; it joins this table with that core. SwapRouter02 is the v3 venue of the Omega swap router prepared for each chain
   * (contracts/deploy/<arbitrum|optimism>.config.json). Reading quotes here does not offer swaps: the
   * clients check the chain's deployments file first (omegaDeployment).
   */
  42161: {
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    positionManager: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
    quoterV2: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
    swapRouter02: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
    weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  },
  10: {
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    positionManager: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
    quoterV2: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
    swapRouter02: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
    weth: '0x4200000000000000000000000000000000000006',
  },
  /**
   * Unichain: Uniswap's own addresses (developers.uniswap.org v3 deployments, Unichain). factory() and WETH9() of
   * SwapRouter02, QuoterV2 and the position manager read on chain 2026-12-22. SwapRouter02 is the v3 venue of the Omega
   * swap router prepared for Unichain (contracts/deploy/unichain.config.json).
   */
  130: {
    factory: '0x1f98400000000000000000000000000000000003',
    positionManager: '0x943e6e07a7e8e791dafc44083e54041d743c46e9',
    quoterV2: '0x385a5cf5f83e99f7bb2852b6a19c3538b9fa7658',
    swapRouter02: '0x73855d06de49d0fe4a9c42636ba96c62da12ff9c',
    weth: '0x4200000000000000000000000000000000000006',
  },
};

export const QUOTER_V2_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
export const FACTORY_ABI = parseAbi(['function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)']);
export const POOL_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
]);
export const SWAP_ROUTER02_ABI = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
]);
/** SwapRouter02 recipient sentinel: the router keeps the output (then `unwrapWETH9` pays ETH to the user). */
export const ROUTER_ADDRESS_THIS = '0x0000000000000000000000000000000000000002' as const;
export const ERC20_APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export interface TokenInfo {
  address: `0x${string}` | 'native';
  symbol: string;
  decimals: number;
}

export interface TierQuote {
  fee: FeeTier;
  pool: `0x${string}`;
  amountOut: bigint;
  gasEstimate: bigint;
  sqrtPriceX96: bigint;
  initializedTicksCrossed: number;
}

export interface QuoteRequest {
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: bigint;
  recipient: `0x${string}`;
  slippageBps: number;
  /** Quote lifetime; default 30 s. */
  ttlMs?: number;
  now?: number;
  /** Restrict tiers (default all four). */
  feeTiers?: readonly FeeTier[];
}

const Q192 = 1n << 192n;

function deployment(chainId: number) {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error(`no Uniswap v3 deployment known for chain ${chainId}`);
  return d;
}

function erc20Of(t: TokenInfo, weth: `0x${string}`): `0x${string}` {
  return t.address === 'native' ? weth : (t.address.toLowerCase() as `0x${string}`);
}

/**
 * Pool addresses per client (a v3 pool's address never changes once created). Found pools are kept for the client's
 * life; "no pool" answers are re-checked after 10 minutes (a pool can be created later). Keyed by the client object, so
 * tests and other chains never share entries.
 */
const POOL_CACHE = new WeakMap<object, Map<string, { pool: `0x${string}` | null; at: number }>>();
const NO_POOL_TTL_MS = 10 * 60_000;

async function poolOf(rc: ReadClient, tokenIn: `0x${string}`, tokenOut: `0x${string}`, fee: FeeTier): Promise<`0x${string}` | null> {
  const d = deployment(rc.chain.id);
  let m = POOL_CACHE.get(rc.client);
  if (!m) POOL_CACHE.set(rc.client, (m = new Map()));
  const [a, b] = BigInt(tokenIn) < BigInt(tokenOut) ? [tokenIn, tokenOut] : [tokenOut, tokenIn];
  const key = `${a}:${b}:${fee}`.toLowerCase();
  const hit = m.get(key);
  if (hit && (hit.pool !== null || Date.now() - hit.at < NO_POOL_TTL_MS)) return hit.pool;
  const raw = (await rc.client.readContract({ address: d.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [getAddress(tokenIn), getAddress(tokenOut), fee] })).toLowerCase() as `0x${string}`;
  const pool = /^0x0{40}$/.test(raw) ? null : raw;
  m.set(key, { pool, at: Date.now() });
  return pool;
}

/**
 * Quote one fee tier. Returns undefined when the pool does not exist or the quoter reverts (no liquidity).
 * slot0 and the quoter call are independent reads at the same block: one round trip. A pool without liquidity quotes
 * 0 out (or reverts) and is skipped.
 */
export async function quoteTier(rc: ReadClient, tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountIn: bigint, fee: FeeTier, blockNumber: bigint, knownPool?: `0x${string}` | null): Promise<TierQuote | undefined> {
  const d = deployment(rc.chain.id);
  const pool = knownPool === undefined ? await poolOf(rc, tokenIn, tokenOut, fee) : knownPool;
  if (!pool) return undefined;
  const data = encodeFunctionData({ abi: QUOTER_V2_ABI, functionName: 'quoteExactInputSingle', args: [{ tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), amountIn, fee, sqrtPriceLimitX96: 0n }] });
  const [slot0, ret] = await Promise.all([
    rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0', blockNumber }),
    rc.client.call({ to: d.quoterV2, data, blockNumber }).then(
      (r) => r.data,
      () => undefined,
    ),
  ]);
  if (!ret) return undefined;
  const [amountOut, , ticks, gasEstimate] = decodeFunctionResult({ abi: QUOTER_V2_ABI, functionName: 'quoteExactInputSingle', data: ret });
  if (amountOut === 0n) return undefined;
  return { fee, pool, amountOut, gasEstimate, sqrtPriceX96: slot0[0], initializedTicksCrossed: Number(ticks) };
}

/**
 * Price impact in bps versus the pre-trade spot price (includes the LP fee). Pure bigint.
 * token0 is the lower address; spot price token1/token0 = sqrtP^2 / 2^192.
 */
export function priceImpactBps(tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountIn: bigint, amountOut: bigint, sqrtPriceX96: bigint): number {
  if (amountIn === 0n || sqrtPriceX96 === 0n) return 10_000;
  const zeroForOne = BigInt(tokenIn) < BigInt(tokenOut);
  const p2 = sqrtPriceX96 * sqrtPriceX96;
  const spotOut = zeroForOne ? (amountIn * p2) / Q192 : (amountIn * Q192) / p2;
  if (spotOut === 0n || amountOut >= spotOut) return 0;
  const bps = ((spotOut - amountOut) * 10_000n) / spotOut;
  return Number(bps > 10_000n ? 10_000n : bps);
}

export function minimumReceived(amountOut: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error('slippageBps out of range');
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
}

export interface UniswapQuoteResult {
  quote: Quote;
  best: TierQuote;
  tiers: TierQuote[];
  blockNumber: bigint;
  provider: string;
}

/** Quote across fee tiers at one pinned block and return the best route as a validated §13.1 Quote. */
export async function quoteUniswapV3ExactIn(rc: ReadClient, req: QuoteRequest): Promise<UniswapQuoteResult> {
  const d = deployment(rc.chain.id);
  if (req.amountIn <= 0n) throw new Error('amountIn must be positive');
  const tIn = erc20Of(req.tokenIn, d.weth);
  const tOut = erc20Of(req.tokenOut, d.weth);
  if (tIn === tOut) throw new Error('tokenIn and tokenOut are the same');
  // Round 1: block number + pool addresses (cached after the first quote) + fee history, all at once.
  // Round 2: every tier's liquidity, slot0 and quote at the pinned block, in parallel.
  const tierList = req.feeTiers ?? UNISWAP_V3_FEE_TIERS;
  const feesP = estimateFees(rc).catch(() => undefined);
  const [blockNumber, pools] = await Promise.all([rc.client.getBlockNumber(), Promise.all(tierList.map((f) => poolOf(rc, tIn, tOut, f)))]);
  const tiers = (await Promise.all(tierList.map((f, i) => quoteTier(rc, tIn, tOut, req.amountIn, f, blockNumber, pools[i] ?? null)))).filter((x): x is TierQuote => !!x);
  if (tiers.length === 0) throw new Error('no Uniswap v3 pool with liquidity for this pair');
  const best = tiers.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
  const fees = await feesP;
  const now = req.now ?? Date.now();
  const chainId = rc.chain.id;
  const tok = (t: TokenInfo) => ({ chainId, address: t.address, symbol: t.symbol, decimals: t.decimals });
  const ethTok = { chainId, address: 'native' as const, symbol: rc.chain.nativeCurrency.symbol, decimals: rc.chain.nativeCurrency.decimals };
  const lpFee = (req.amountIn * BigInt(best.fee)) / 1_000_000n;
  const ethOut = req.tokenOut.address === 'native';
  // Router overhead margin over the quoter estimate (+ the WETH → ETH unwrap when you receive ETH).
  const gasUnits = best.gasEstimate + 60_000n + (ethOut ? 30_000n : 0n);
  const input: QuoteInput = {
    schemaVersion: 1,
    quoteId: `univ3:${chainId}:${blockNumber}:${tIn}:${tOut}:${best.fee}:${req.amountIn}`,
    providerId: 'uniswap-v3',
    sourceChainId: chainId,
    destinationChainId: chainId,
    tokenIn: tok(req.tokenIn),
    tokenOut: tok(req.tokenOut),
    amountIn: req.amountIn.toString(),
    expectedAmountOut: best.amountOut.toString(),
    minimumReceived: minimumReceived(best.amountOut, req.slippageBps).toString(),
    priceImpactBps: priceImpactBps(tIn, tOut, req.amountIn, best.amountOut, best.sqrtPriceX96),
    slippageBps: req.slippageBps,
    fees: [
      { kind: 'provider', label: `Uniswap v3 LP fee ${best.fee / 10_000}%`, token: tok(req.tokenIn), amount: lpFee.toString(), precision: 'exact' },
      { kind: 'network', label: 'Network fee (estimate)', token: ethTok, amount: fees ? (gasUnits * fees.maxFeePerGas).toString() : '0', precision: fees ? 'maximum' : 'estimate' },
      { kind: 'omega', label: 'Omega fee', token: tok(req.tokenIn), amount: '0', precision: 'exact' },
    ],
    createdAt: now,
    expiresAt: now + (req.ttlMs ?? 30_000),
    routeSteps: [{ index: 0, kind: 'swap', chainId, protocol: 'uniswap-v3', target: d.swapRouter02, tokenIn: tok(req.tokenIn), tokenOut: tok(req.tokenOut), visibility: 'public' }],
    privacyMode: 'public',
    limitations: [
      'Public on-chain swap: amounts, addresses and timing are visible on the ledger.',
      'Single-pool route; no aggregation across pools or protocols, so this may not be the best price.',
      `Quoted with eth_call at block ${blockNumber} from ${rc.provider}; the price can move before inclusion.`,
      'No Omega fee is charged on this route (no fee contract is deployed).',
      ...(ethOut ? ['You receive plain ETH: the router swaps to WETH and unwraps it to ETH in the same transaction (minimum enforced on the ETH paid out).'] : []),
      ...(fees ? [] : ['Network fee could not be estimated.']),
    ],
    target: d.swapRouter02,
    expectedAction: { description: `Swap ${req.tokenIn.symbol} for ${req.tokenOut.symbol} on Uniswap v3 (fee tier ${best.fee})${ethOut ? ', unwrapped to ETH' : ''}`, selector: '0x5ae401dc' },
    recipient: req.recipient,
    ...(req.tokenIn.address !== 'native' ? { approval: { token: tok(req.tokenIn), spender: d.swapRouter02, amount: req.amountIn.toString() } } : {}),
  };
  return { quote: QuoteSchema.parse(input), best, tiers, blockNumber, provider: rc.provider };
}

export interface SwapTx {
  to: `0x${string}`;
  data: Hex;
  value: bigint;
}

/**
 * SwapRouter02 calldata: multicall(deadline, [exactInputSingle(...)]). Recipient must equal the quote
 * recipient (the user). Fee tier is taken from the route; deadline = quote expiry (seconds).
 */
export function buildExactInputSingleTx(chainId: number, quote: Quote, fee: FeeTier): SwapTx {
  const d = deployment(chainId);
  if (quote.sourceChainId !== chainId || quote.destinationChainId !== chainId) throw new Error('quote chain mismatch');
  if (quote.target !== d.swapRouter02) throw new Error('quote target is not the verified SwapRouter02');
  if (quote.minimumReceived === 0n) throw new Error('refusing to build a swap with amountOutMinimum = 0');
  if (quote.tokenIn.address === 'native' && quote.tokenOut.address === 'native') throw new Error('tokenIn and tokenOut are the same');
  const tokenIn = quote.tokenIn.address === 'native' ? d.weth : quote.tokenIn.address;
  const ethOut = quote.tokenOut.address === 'native';
  const tokenOut = ethOut ? d.weth : quote.tokenOut.address;
  // ETH out: the router keeps the WETH (ADDRESS_THIS) and unwrapWETH9 pays at least the minimum, as ETH, to the user,
  // in the same transaction. The minimum is enforced twice (swap and unwrap).
  const inner = encodeFunctionData({
    abi: SWAP_ROUTER02_ABI,
    functionName: 'exactInputSingle',
    args: [{ tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), fee, recipient: ethOut ? ROUTER_ADDRESS_THIS : getAddress(quote.recipient), amountIn: quote.amountIn, amountOutMinimum: quote.minimumReceived, sqrtPriceLimitX96: 0n }],
  });
  const calls: Hex[] = [inner];
  if (ethOut) calls.push(encodeFunctionData({ abi: SWAP_ROUTER02_ABI, functionName: 'unwrapWETH9', args: [quote.minimumReceived, getAddress(quote.recipient)] }));
  const deadline = BigInt(Math.floor(quote.expiresAt / 1000));
  const data = encodeFunctionData({ abi: SWAP_ROUTER02_ABI, functionName: 'multicall', args: [deadline, calls] });
  return { to: d.swapRouter02, data, value: quote.tokenIn.address === 'native' ? quote.amountIn : 0n };
}

/** Exact-amount approval for the router (never unlimited). */
export function buildExactApprovalTx(token: `0x${string}`, spender: `0x${string}`, amount: bigint): SwapTx {
  if (amount === (1n << 256n) - 1n) throw new Error('unlimited approvals are not built');
  return { to: token, data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: 'approve', args: [getAddress(spender), amount] }), value: 0n };
}

const SWAP_ROUTER02_PATH_ABI = parseAbi([
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
]);

/**
 * SwapRouter02 calldata for a multi-hop v3 path: multicall(deadline, [exactInput(path, recipient, amountIn, minOut)]).
 * Direct router route (no Omega adapter, so no Omega fee). `payWithEth` sends amountIn as ETH: the path must start with
 * WETH (SwapRouter02 wraps msg.value). `receiveEth` pays the output as ETH: the path must end with WETH; the router keeps
 * the WETH and `unwrapWETH9(minAmountOut, recipient)` pays it out as ETH in the same transaction.
 */
export function buildExactInputPathTx(chainId: number, p: { path: Hex; recipient: `0x${string}`; amountIn: bigint; minAmountOut: bigint; deadlineSeconds: bigint; payWithEth?: boolean; receiveEth?: boolean }): SwapTx {
  const d = deployment(chainId);
  if (p.minAmountOut <= 0n) throw new Error('refusing to build a swap with amountOutMinimum = 0');
  if (p.amountIn <= 0n) throw new Error('amountIn must be positive');
  if (p.payWithEth && p.path.slice(0, 42).toLowerCase() !== d.weth) throw new Error('paying with ETH needs a path that starts with WETH');
  if (p.receiveEth && `0x${p.path.slice(-40)}`.toLowerCase() !== d.weth) throw new Error('receiving ETH needs a path that ends with WETH');
  const inner = encodeFunctionData({ abi: SWAP_ROUTER02_PATH_ABI, functionName: 'exactInput', args: [{ path: p.path, recipient: p.receiveEth ? ROUTER_ADDRESS_THIS : getAddress(p.recipient), amountIn: p.amountIn, amountOutMinimum: p.minAmountOut }] });
  const calls: Hex[] = [inner];
  if (p.receiveEth) calls.push(encodeFunctionData({ abi: SWAP_ROUTER02_ABI, functionName: 'unwrapWETH9', args: [p.minAmountOut, getAddress(p.recipient)] }));
  const data = encodeFunctionData({ abi: SWAP_ROUTER02_PATH_ABI, functionName: 'multicall', args: [p.deadlineSeconds, calls] });
  return { to: d.swapRouter02, data, value: p.payWithEth ? p.amountIn : 0n };
}
