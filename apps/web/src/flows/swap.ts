/**
 * Swap flow logic (brief §13.1/13.2): live read-only Uniswap v3 quotes on Robinhood Chain (4663) via QuoterV2
 * (Base 8453 swaps go only through the Omega swap contract: flows/anyToken.ts)
 * eth_call, exact-amount approval, SwapRouter02 multicall(exactInputSingle) built locally, and a review that
 * cross-checks the built calldata against the quote before anything can be signed.
 *
 * Submitting is a REAL transaction signed by the user's own wallet; see writeGate.ts for the conditions.
 */
import { keccak256, type Hex } from 'viem';
import {
  buildExactApprovalTx,
  buildExactInputSingleTx,
  checkHopsTwap,
  quoteUniswapV3ExactIn,
  summarizeTwap,
  UNISWAP_V3_DEPLOYMENTS,
  UNIVERSAL_ADAPTER_DEPLOYMENTS,
  isSwapRouter,
  remoteFeatureDeployed,
  ROUTER_ADDRESS_THIS,
  type FeeTier,
  type ReadClient,
  type TwapCheck,
  type UniswapQuoteResult,
} from '@omega/chain';
import { NEXT_NETWORKS, assetId, assetUsability, quoteSecondsRemaining, type Asset, type Material, type Quote } from '@omega/domain';
import { analyzeTransaction, decodeCalldata, flattenCalls, type AnalysisReport } from '@omega/security';
import { toTokenInfo } from './tokens.ts';
import type { Fresh } from '../data/queryCache.ts';

export const SLIPPAGE_PRESETS_BPS = [10, 50, 100] as const;
export const MAX_SLIPPAGE_BPS = 500;
/** Quote lifetime and on-chain deadline. Prices refresh every 10 s on the page; 60 s leaves time for the wallet sheet. */
export const QUOTE_TTL_MS = 60_000;
/** A quote older than this (but not expired) is shown as STALE with a refresh action. */
export const STALE_PRICE_MS = 15_000;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

export type PairProblem = 'same_token' | 'wrong_chain' | 'unusable';

/**
 * Pair problems that no check can fix. Unverified tokens are NOT refused here: they go through the token risk check
 * (flows/anyToken.ts) before review. Tokens flagged as spam or unsupported are never swapped. Plain ETH works on both
 * sides: paid in, the router wraps it; paid out, the router unwraps WETH to ETH in the same transaction.
 */
export function pairProblem(a: Asset, b: Asset, chainId = 4663): PairProblem | null {
  if (a.chainId !== chainId || b.chainId !== chainId || !SWAP_CHAINS.includes(chainId)) return 'wrong_chain';
  if (!assetUsability(a).usable || !assetUsability(b).usable) return 'unusable';
  const norm = (x: Asset) => (x.address === 'native' ? UNISWAP_V3_DEPLOYMENTS[chainId]!.weth : x.address);
  if (norm(a) === norm(b)) return 'same_token';
  return null;
}

/**
 * Networks the swap page serves: Robinhood Chain, and Base (Omega swap contract only; see anyToken.ts). The next
 * networks (Arbitrum One, OP Mainnet, Ethereum) join once Omega's swap contract is in their deployments files.
 */
export const SWAP_CHAINS: readonly number[] = [4663, 8453, ...NEXT_NETWORKS.map((n) => n.chainId).filter((id) => remoteFeatureDeployed(id, 'swap'))];

export const PAIR_PROBLEM_TEXT: Record<PairProblem, string> = {
  same_token: 'Pick two different tokens. ETH and WETH count as the same thing here.',
  wrong_chain: 'Swaps only work on Robinhood Chain (4663).',
  unusable: 'This token is marked as spam or not supported, so it can’t be swapped here.',
};

/** The verified-pair path (single pool, exactInputSingle) only handles ETH, WETH and USDG. */
export function isVerifiedPair(a: Asset, b: Asset): boolean {
  return a.verification === 'verified' && b.verification === 'verified';
}

export function slippageWarning(bps: number): 'ok' | 'high' | 'invalid' {
  if (!Number.isInteger(bps) || bps < 1 || bps > MAX_SLIPPAGE_BPS) return 'invalid';
  return bps > 100 ? 'high' : 'ok';
}

export interface QuoteRequestInput {
  tokenIn: Asset;
  tokenOut: Asset;
  amountIn: bigint;
  /** The connected account. Without a wallet the quote is read-only and cannot be reviewed. */
  recipient: `0x${string}` | null;
  slippageBps: number;
  now?: number;
}

export interface SwapQuote extends UniswapQuoteResult {
  /** Pool price versus its 30-minute average (round-4 check: was the price just pushed?). */
  twap: TwapCheck;
  observedAt: number;
  /** True when quoted without a connected account (recipient = zero address; review disabled). */
  readOnly: boolean;
}

export async function fetchSwapQuote(rc: ReadClient, i: QuoteRequestInput): Promise<Fresh<SwapQuote>> {
  const problem = pairProblem(i.tokenIn, i.tokenOut);
  if (problem) throw new Error(PAIR_PROBLEM_TEXT[problem]);
  if (!isVerifiedPair(i.tokenIn, i.tokenOut)) throw new Error('This pair needs the token check and the any-token route.');
  if (slippageWarning(i.slippageBps) === 'invalid') throw new Error(`Slippage must be between 1 and ${MAX_SLIPPAGE_BPS} bps.`);
  const res = await quoteUniswapV3ExactIn(rc, {
    tokenIn: toTokenInfo(i.tokenIn),
    tokenOut: toTokenInfo(i.tokenOut),
    amountIn: i.amountIn,
    recipient: i.recipient ?? ZERO_ADDRESS,
    slippageBps: i.slippageBps,
    ttlMs: QUOTE_TTL_MS,
    ...(i.now !== undefined ? { now: i.now } : {}),
  });
  const weth = UNISWAP_V3_DEPLOYMENTS[rc.chain.id]!.weth;
  const erc = (a: Asset) => (a.address === 'native' ? weth : (String(a.address).toLowerCase() as `0x${string}`));
  const twap = await checkHopsTwap(rc, [{ pool: res.best.pool, tokenIn: erc(i.tokenIn), tokenOut: erc(i.tokenOut), fee: res.best.fee }], { blockNumber: res.blockNumber }).catch(() => summarizeTwap([], 0));
  return { data: { ...res, twap, observedAt: res.quote.createdAt, readOnly: i.recipient === null }, source: res.provider, block: res.blockNumber };
}

/**
 * Review gate for the average-price check: a pool price that moved against the user by more than the threshold
 * (twap.ts) needs an explicit "continue anyway". Unavailable checks and moves in the user's favour are shown, not gated.
 */
export function twapGate(t: TwapCheck | undefined, acknowledged: boolean): { allowed: boolean; reason: string | null } {
  if (!t || !t.needsConfirm || acknowledged) return { allowed: true, reason: null };
  return { allowed: false, reason: 'The price just moved against you. Read the warning and tick “Continue anyway” to review, or wait and get a new price.' };
}

export function quoteKey(i: { tokenIn: Asset; tokenOut: Asset; amountIn: bigint; recipient: string | null; slippageBps: number }): string {
  return `quote:swap:${assetId(i.tokenIn)}>${assetId(i.tokenOut)}:${i.amountIn}:${i.slippageBps}:${i.recipient ?? 'none'}`;
}

export interface QuoteClock {
  expired: boolean;
  secondsLeft: number;
  ageMs: number;
  stale: boolean;
}

export function quoteClock(q: Pick<Quote, 'expiresAt' | 'createdAt'>, now: number): QuoteClock {
  const expired = now >= q.expiresAt;
  const ageMs = Math.max(0, now - q.createdAt);
  return { expired, secondsLeft: quoteSecondsRemaining(q, now), ageMs, stale: !expired && ageMs >= STALE_PRICE_MS };
}

export function impactLevel(bps: number): 'low' | 'notable' | 'high' {
  if (bps >= 500) return 'high';
  if (bps >= 100) return 'notable';
  return 'low';
}

export interface BuiltTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
  /** Explicit gas limit (vault transactions on Base); otherwise the wallet estimates. */
  gas?: bigint;
}

export interface ReviewCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface SwapStep {
  id: 'approve' | 'swap' | 'unwrap';
  title: string;
  tx: BuiltTx;
  analysis: AnalysisReport;
  checks: ReviewCheck[];
  material: Material;
}

export interface SwapPlan {
  steps: SwapStep[];
  /** Every check of every step passed: the payload matches the reviewed quote. */
  consistent: boolean;
  fee: FeeTier;
}

/**
 * Build the exact transactions for a quote and verify them against it (the analyzer decodes our own calldata
 * independently; any mismatch blocks signing). `allowance` is the current router allowance (undefined for ETH).
 */
export function planSwap(q: SwapQuote, account: `0x${string}`, allowance: bigint | undefined, now: number): SwapPlan {
  const quote = q.quote;
  const fee = q.best.fee;
  const chainId = quote.sourceChainId;
  const router = UNISWAP_V3_DEPLOYMENTS[chainId]?.swapRouter02;
  if (!router) throw new Error('no verified router for this chain');
  if (quote.recipient.toLowerCase() !== account.toLowerCase()) throw new Error('quote recipient is not the connected account; re-quote');
  const steps: SwapStep[] = [];
  const intentSwap = { kind: 'swap' as const, recipient: account, spender: router };

  const approve = approvalStep(quote, account, allowance, router, now);
  if (approve) steps.push(approve);

  const s = buildExactInputSingleTx(chainId, quote, fee);
  const tx: BuiltTx = { chainId, to: s.to, data: s.data, value: s.value };
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: intentSwap, contractInfo: knownContract });
  const decoded = decodeCalldata(tx.to, tx.data, tx.value);
  const deadline = (decoded.args['0'] as bigint | undefined) ?? -1n;
  const checks: ReviewCheck[] = [
    { label: 'Calls the verified Uniswap SwapRouter02', ok: tx.to === router, detail: tx.to },
    ...payoutChecks(decoded, quote, account),
    { label: 'Deadline equals the quote expiry', ok: deadline === BigInt(Math.floor(quote.expiresAt / 1000)), detail: `${deadline} (unix s)` },
    { label: 'Sends ETH only when ETH is the input', ok: quote.tokenIn.address === 'native' ? tx.value === quote.amountIn : tx.value === 0n, detail: `${tx.value} wei` },
  ];
  steps.push({ id: 'swap', title: `Swap ${quote.tokenIn.symbol} for ${quote.tokenOut.symbol}`, tx, analysis, checks, material: material(chainId, account, tx, assetId({ chainId, address: quote.tokenIn.address }), quote.amountIn, { recipient: account, slippageBps: quote.slippageBps, providerId: quote.providerId }) });

  return { steps, consistent: steps.every((st) => st.checks.every((c) => c.ok)), fee };
}

/**
 * Read back, from our own calldata, who gets the output and how much at least. Token out: the swap pays you directly.
 * ETH out: the swap pays the router itself (ADDRESS_THIS) and the only other call is unwrapWETH9 paying at least the
 * minimum to you; any other call in the multicall fails the check.
 */
export function payoutChecks(decoded: ReturnType<typeof decodeCalldata>, quote: Quote, account: `0x${string}`): ReviewCheck[] {
  const calls = flattenCalls(decoded).filter((n) => n.kind !== 'multicall');
  const swap = calls.find((n) => n.kind === 'swap');
  const me = account.toLowerCase();
  const common = [{ label: 'Amount in matches the quote', ok: swap?.amount === quote.amountIn, detail: `${swap?.amount ?? '?'} base units` }];
  if (quote.tokenOut.address !== 'native') {
    return [
      { label: 'You are the recipient', ok: swap?.recipient === me && calls.length === 1, detail: swap?.recipient ?? 'not decoded' },
      ...common,
      { label: 'Minimum received matches the quote', ok: swap?.amountMin === quote.minimumReceived && quote.minimumReceived > 0n, detail: `${swap?.amountMin ?? '?'} base units` },
    ];
  }
  const unwrap = calls.find((n) => n.functionName === 'unwrapWETH9');
  return [
    { label: 'The router keeps the WETH only to unwrap it', ok: swap?.recipient === ROUTER_ADDRESS_THIS && calls.length === 2, detail: swap?.recipient ?? 'not decoded' },
    { label: 'ETH is paid out to you', ok: unwrap?.recipient === me, detail: unwrap?.recipient ?? 'no unwrap call' },
    ...common,
    { label: 'Minimum received matches the quote (swap and ETH payout)', ok: swap?.amountMin === quote.minimumReceived && unwrap?.amountMin === quote.minimumReceived && quote.minimumReceived > 0n, detail: `${unwrap?.amountMin ?? '?'} wei` },
  ];
}

/**
 * Exact-amount approval step for the spender (Uniswap SwapRouter02, or the Omega swap contract) when the current
 * allowance does not cover the quote (else null).
 */
export function approvalStep(quote: Quote, account: `0x${string}`, allowance: bigint | undefined, router: `0x${string}`, now: number, spenderName = 'the verified Uniswap SwapRouter02'): SwapStep | null {
  if (!quote.approval || (allowance ?? 0n) >= quote.approval.amount) return null;
  const chainId = quote.sourceChainId;
  const token = quote.approval.token.address as `0x${string}`;
  const a = buildExactApprovalTx(token, quote.approval.spender, quote.approval.amount);
  const tx: BuiltTx = { chainId, to: a.to, data: a.data, value: a.value };
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'approve', spender: router, token }, contractInfo: knownContract });
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = [
    { label: `Approves ${spenderName}`, ok: d.kind === 'erc20_approve' && d.spender === router.toLowerCase(), detail: d.spender ?? 'not decoded' },
    { label: 'Exact amount, not unlimited', ok: d.amount === quote.amountIn, detail: `${d.amount ?? '?'} base units` },
    { label: 'Token is the input token', ok: d.token === token && token === quote.tokenIn.address, detail: token },
  ];
  return { id: 'approve', title: `Give permission to spend exactly this much ${quote.tokenIn.symbol}`, tx, analysis, checks, material: material(chainId, account, tx, assetId({ chainId, address: quote.tokenIn.address }), quote.amountIn, { recipient: router, providerId: quote.providerId }) };
}

export function material(chainId: number, from: `0x${string}`, tx: BuiltTx, asset: string, amount: bigint, extra: Partial<Material>): Material {
  return { chainId, from: from.toLowerCase() as `0x${string}`, to: tx.to, assetId: asset, amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), ...extra };
}

/** Contracts with verified status from the support matrix (D/C evidence). Unknown otherwise. */
export function knownContract(address: `0x${string}`) {
  const d = UNISWAP_V3_DEPLOYMENTS[4663]!;
  const known: Record<string, string> = {
    [d.swapRouter02]: 'Uniswap SwapRouter02',
    [d.quoterV2]: 'Uniswap QuoterV2',
    [d.weth]: 'WETH',
    '0x5fc5360d0400a0fd4f2af552add042d716f1d168': 'USDG',
    '0x73991a25c818bf1f1128deaab1492d45638de0d3': 'Uniswap v3 NonfungiblePositionManager',
  };
  // Base: the verified Uniswap contracts and tokens (packages/chain uniswap.ts, flows/tokens.ts TOKENS_8453).
  const b = UNISWAP_V3_DEPLOYMENTS[8453];
  if (b) Object.assign(known, { [b.swapRouter02]: 'Uniswap SwapRouter02 (Base)', [b.quoterV2]: 'Uniswap QuoterV2 (Base)', [b.weth]: 'WETH (Base)', [b.positionManager]: 'Uniswap v3 NonfungiblePositionManager (Base)', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC (Base)' });
  // Omega's own swap contract per chain, once the deployments file names it (never a guessed address).
  // The remote-chain core lands at the same addresses on every network deployed from the same deployer nonce (Base,
  // Arbitrum One, OP Mainnet): such an address is named without a network.
  const seen = new Map<string, number[]>();
  for (const chainId of SWAP_CHAINS) {
    const omega = UNIVERSAL_ADAPTER_DEPLOYMENTS[chainId];
    if (omega) seen.set(omega.toLowerCase(), [...(seen.get(omega.toLowerCase()) ?? []), chainId]);
  }
  for (const [omega, chains] of seen) {
    const chainId = chains[0]!;
    const net = chains.length > 1 || chainId === 4663 ? '' : ` (${chainId === 8453 ? 'Base' : (NEXT_NETWORKS.find((n) => n.chainId === chainId)?.name ?? `chain ${chainId}`)})`;
    known[omega] = `${isSwapRouter(chainId, omega) ? 'Omega swap contract (OmegaSwapRouter)' : 'Omega swap contract (OmegaUniversalSwapAdapter)'}${net}`;
  }
  const name = known[address.toLowerCase()];
  return name ? { verification: 'verified' as const, name, source: 'chain-support-matrix v1.0.0' } : undefined;
}

export interface GasCheck {
  ok: boolean;
  required: bigint;
  available: bigint;
}

/** Native balance must cover the maximum network fee (+ the ETH sent when ETH is the input). */
export function gasCheck(nativeBalance: bigint, networkFeeMax: bigint, valueIn: bigint): GasCheck {
  const required = networkFeeMax + valueIn;
  return { ok: nativeBalance >= required, required, available: nativeBalance };
}
