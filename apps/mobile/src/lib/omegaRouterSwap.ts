/**
 * Swap through the live Omega swap contract (OmegaSwapRouter, 4663) from the phone wallet. Same shared builder and
 * independent calldata check as the browser extension (@omega/security buildOmegaRouterSwap). Pure; nothing signs here.
 */
import type { AnyTokenRoute, SwapTx } from '@omega/chain';
import { buildOmegaRouterSwap } from '@omega/security';

/** Seconds a swap through Omega stays valid on chain once signed (the contract refuses it after). */
export const OMEGA_SWAP_DEADLINE_S = 300n;

/**
 * Swap through the live Omega swap contract, built at the moment you tap: a fresh deadline, then the independent
 * calldata check. Throws (nothing to sign) if any check fails.
 */
export function omegaRouterTx(p: { nowSeconds?: bigint; adapter: `0x${string}`; account: `0x${string}`; route: AnyTokenRoute; tokenIn: `0x${string}` | 'native'; tokenOut: `0x${string}`; amountIn: bigint }): SwapTx {
  const nowS = p.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
  const b = buildOmegaRouterSwap({ chainId: 4663, adapter: p.adapter, account: p.account, route: p.route, tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, feeBps: p.route.feeBps, deadline: nowS + OMEGA_SWAP_DEADLINE_S, nowSeconds: nowS });
  if (!b.ok) throw new Error(`Our independent check stopped this swap: ${b.checks.filter((c) => !c.ok).map((c) => c.label).join('; ')}.`);
  return { to: b.tx.to, data: b.tx.data, value: b.tx.value };
}
