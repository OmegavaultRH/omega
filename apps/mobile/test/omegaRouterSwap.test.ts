/**
 * Phone swaps through the live Omega swap contract (OmegaSwapRouter 0x87fAC6d1… on 4663). Synthetic account and route;
 * nothing is signed or sent.
 */
import { describe, expect, it } from 'vitest';
import { decodeCalldata } from '@omega/security';
import { UNISWAP_V3_DEPLOYMENTS, universalAdapterFor, v3Leg, type AnyTokenRoute } from '@omega/chain';
import { omegaRouterTx, OMEGA_SWAP_DEADLINE_S } from '../src/lib/omegaRouterSwap';

const D = UNISWAP_V3_DEPLOYMENTS[4663]!;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const ME = '0x000000000000000000000000000000000000beef' as const;
const nowSeconds = 1_800_000_000n;
const route = (tIn: `0x${string}`, tOut: `0x${string}`, feeBps = 30) => ({ legs: [v3Leg(D.swapRouter02, [tIn, tOut], [500])], legLabels: ['Uniswap v3 0.05%'], feeToken: tIn === USDG ? USDG : D.weth, feeBps, minAmountOut: 10n ** 6n }) as unknown as AnyTokenRoute;

describe('phone swap through the Omega swap contract', () => {
  const adapter = universalAdapterFor(4663)!.toLowerCase() as `0x${string}`;
  it('the active Omega swap contract is the live router', () => {
    expect(adapter).toBe('0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b');
  });
  it('ETH → USDG: goes to the router, value = amount, you are the recipient, deadline 5 minutes', () => {
    const tx = omegaRouterTx({ adapter, account: ME, route: route(D.weth, USDG), tokenIn: 'native', tokenOut: USDG, amountIn: 10n ** 15n, nowSeconds });
    expect(tx.to).toBe(adapter);
    expect(tx.value).toBe(10n ** 15n);
    const d = decodeCalldata(tx.to, tx.data, tx.value);
    expect(d.kind).toBe('swap');
    expect(d.recipient?.toLowerCase()).toBe(ME);
    expect((d.args as { quote: { deadline: bigint } }).quote.deadline).toBe(nowSeconds + OMEGA_SWAP_DEADLINE_S);
  });
  it('USDG → WETH: no ETH sent', () => {
    const tx = omegaRouterTx({ adapter, account: ME, route: route(USDG, D.weth), tokenIn: USDG, tokenOut: D.weth, amountIn: 5_000_000n, nowSeconds });
    expect(tx.value).toBe(0n);
  });
  it('refuses to build when the route goes to a contract outside the pinned list', () => {
    const bad = { ...route(D.weth, USDG), legs: [v3Leg('0x00000000000000000000000000000000000bad00', [D.weth, USDG], [500])] } as AnyTokenRoute;
    expect(() => omegaRouterTx({ adapter, account: ME, route: bad, tokenIn: 'native', tokenOut: USDG, amountIn: 10n ** 15n, nowSeconds })).toThrow(/independent check/);
  });
});
