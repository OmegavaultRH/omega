/**
 * Independent check of an OmegaUniversalSwapAdapter.swap transaction before the wallet signs it: decode the calldata
 * we are about to send and compare every field with what the user reviewed. Pure; no network.
 */
import type { Address, Hex } from 'viem';
import { validateUniversalQuote, UniversalQuoteError, UNIVERSAL_LEG_KIND, type UniversalSwapQuoteStruct } from '@omega/chain';
import { decodeCalldata } from './decode.ts';

export interface UniversalSwapExpectation {
  chainId: number;
  adapter: Address;
  user: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** The minimum the user saw on the review screen. The calldata may not ask for less. */
  minAmountOut: bigint;
  /** Fee rate the user saw (bps). */
  feeBps: number;
  payWithEth: boolean;
  /** The WETH output is delivered as ETH (OmegaSwapRouter.swapToEth). Default false: the ERC-20 output (`swap`). */
  receiveEth?: boolean;
  /** Venues (routers, PoolManager, v2 factory, extension venues) the adapter is known to allow. */
  allowedVenues: readonly Address[];
  approvedHooks?: readonly Address[];
  weth?: Address;
  collector?: Address;
  nowSeconds?: bigint;
  maxDeadlineSeconds?: bigint;
  isFeeAsset?: (t: Address) => boolean;
}

export interface UniversalSwapVerification {
  ok: boolean;
  problems: string[];
  quote?: UniversalSwapQuoteStruct;
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function verifyUniversalSwapCall(tx: { chainId: number; to: Address; data: Hex; value: bigint }, e: UniversalSwapExpectation): UniversalSwapVerification {
  const problems: string[] = [];
  if (tx.chainId !== e.chainId) problems.push('Wrong network.');
  if (!same(tx.to, e.adapter)) problems.push('This transaction does not go to the Omega swap contract.');
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const args = d.args as { quote?: any; universal?: boolean; receiveEth?: boolean } | undefined;
  if (d.kind !== 'swap' || !args?.universal || !args.quote) return { ok: false, problems: [...problems, 'We could not read this swap.'] };
  const q = args.quote as UniversalSwapQuoteStruct;
  if (!same(q.user, e.user)) problems.push('The swap is for a different account.');
  if (!same(q.recipient, e.user)) problems.push('The tokens would go to a different address than yours.');
  if (!same(q.tokenIn, e.tokenIn)) problems.push('The token you pay with is not the one you picked.');
  if (!same(q.tokenOut, e.tokenOut)) problems.push('The token you receive is not the one you picked.');
  if (q.amountIn !== e.amountIn) problems.push('The amount you pay differs from what you reviewed.');
  if (q.minAmountOut < e.minAmountOut) problems.push('The minimum you receive is lower than what you reviewed.');
  if (Number(q.feeBps) !== e.feeBps) problems.push('The Omega fee differs from what you reviewed.');
  if (e.payWithEth ? tx.value !== q.amountIn : tx.value !== 0n) problems.push('The ETH sent with this transaction is wrong.');
  if (e.payWithEth && e.weth && !same(q.tokenIn, e.weth)) problems.push('Paying with ETH only works when the input is ETH.');
  if (!!args.receiveEth !== !!e.receiveEth) problems.push(e.receiveEth ? 'This swap would pay out WETH, not ETH as you reviewed.' : 'This swap would pay out ETH, not the token you reviewed.');
  if (args.receiveEth && (!e.weth || !same(q.tokenOut, e.weth))) problems.push('Getting ETH back only works when the output is ETH.');
  for (const leg of q.legs) {
    if (!e.allowedVenues.some((v) => same(v, leg.venue))) problems.push('The route uses a contract Omega does not know.');
    if (leg.kind !== UNIVERSAL_LEG_KIND.v3 && leg.kind !== UNIVERSAL_LEG_KIND.v4 && leg.kind !== UNIVERSAL_LEG_KIND.v2 && leg.kind !== UNIVERSAL_LEG_KIND.venue) problems.push('The route has an unknown step.');
  }
  try {
    validateUniversalQuote(q, {
      ...(e.nowSeconds !== undefined ? { nowSeconds: e.nowSeconds } : {}),
      ...(e.maxDeadlineSeconds !== undefined ? { maxDeadlineSeconds: e.maxDeadlineSeconds } : {}),
      ...(e.isFeeAsset ? { isFeeAsset: (t: Address) => e.isFeeAsset!(t.toLowerCase() as Address) } : {}),
      ...(e.approvedHooks ? { approvedHooks: e.approvedHooks } : {}),
      ...(e.weth ? { weth: e.weth } : {}),
      ...(e.collector ? { collector: e.collector } : {}),
      adapter: e.adapter,
    });
  } catch (err) {
    problems.push(err instanceof UniversalQuoteError ? err.message : 'The swap details failed a safety check.');
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)], quote: q };
}
