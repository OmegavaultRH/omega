import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { SWAP_ROUTER_DEPLOYMENTS, UNISWAP_V3_DEPLOYMENTS, v3Leg, type AnyTokenRoute } from '@omega/chain';
import { buildOmegaRouterSwap, omegaPinnedVenues } from './omegaRouterSwap.ts';
import { decodeCalldata } from './decode.ts';

// The live Omega swap router on 4663 (deployments file); synthetic user, never broadcast.
const SR = SWAP_ROUTER_DEPLOYMENTS[4663]!;
const D = UNISWAP_V3_DEPLOYMENTS[4663]!;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Address;
const USER = '0x000000000000000000000000000000000000beef' as Address;
const nowS = 1_800_000_000n;
const route = (tIn: Address, tOut: Address, feeToken: Address) => ({ legs: [v3Leg(D.swapRouter02, [tIn, tOut], [500])], feeToken, feeBps: 30, minAmountOut: 10n ** 15n, legLabels: ['Uniswap v3 0.05%'] }) as unknown as AnyTokenRoute;

describe('buildOmegaRouterSwap (shared by extension and phone)', () => {
  it('pins the router to 0x87fAC6d1… and the venue list', () => {
    expect(SR.toLowerCase()).toBe('0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b');
    expect(omegaPinnedVenues(4663)).toContain(D.swapRouter02.toLowerCase());
    expect(omegaPinnedVenues(137)).toEqual([]);
  });
  it('ETH in: sends value, no approval, every check passes', () => {
    const r = buildOmegaRouterSwap({ chainId: 4663, adapter: SR, account: USER, route: route(D.weth, USDG, D.weth), tokenIn: 'native', tokenOut: USDG, amountIn: 10n ** 16n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS, nonce: 7n });
    expect(r.ok).toBe(true);
    expect(r.tx.to).toBe(SR.toLowerCase());
    expect(r.tx.value).toBe(10n ** 16n);
    expect(r.approveToken).toBeNull();
    expect(decodeCalldata(r.tx.to, r.tx.data, r.tx.value).kind).toBe('swap');
  });
  it('token in, ETH out: swapToEth, exact approval token named', () => {
    const r = buildOmegaRouterSwap({ chainId: 4663, adapter: SR, account: USER, route: route(USDG, D.weth, USDG), tokenIn: USDG, tokenOut: 'native', amountIn: 100_000_000n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS });
    expect(r.ok).toBe(true);
    expect(r.receiveEth).toBe(true);
    expect(r.tx.value).toBe(0n);
    expect(r.approveToken).toBe(USDG);
  });
  it('a fee rate other than the one shown fails the check', () => {
    const r = buildOmegaRouterSwap({ chainId: 4663, adapter: SR, account: USER, route: route(D.weth, USDG, D.weth), tokenIn: 'native', tokenOut: USDG, amountIn: 10n ** 16n, feeBps: 10, deadline: nowS + 300n, nowSeconds: nowS });
    expect(r.ok).toBe(false);
  });
  it('a venue outside the pinned list fails the check', () => {
    const bad = { ...route(D.weth, USDG, D.weth), legs: [v3Leg('0x00000000000000000000000000000000000bad00', [D.weth, USDG], [500])] } as AnyTokenRoute;
    const r = buildOmegaRouterSwap({ chainId: 4663, adapter: SR, account: USER, route: bad, tokenIn: 'native', tokenOut: USDG, amountIn: 10n ** 16n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS });
    expect(r.ok).toBe(false);
  });
});

describe('buildOmegaRouterSwap on Base (8453)', () => {
  const B = UNISWAP_V3_DEPLOYMENTS[8453]!;
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address;
  const SR_B = '0x00000000000000000000000000000000005a8453' as Address; // synthetic: not deployed on Base yet
  const routeB = (legs: AnyTokenRoute['legs']) => ({ legs, feeToken: B.weth, feeBps: 30, minAmountOut: 10n ** 6n, legLabels: ['Uniswap v3 0.05%'] }) as unknown as AnyTokenRoute;
  it('pins the three Uniswap venues on Base and no Pons', () => {
    expect(omegaPinnedVenues(8453)).toEqual(['0x2626664c2603336e57b271c5c0b26f421741e481', '0x498581ff718922c3f8e6a244956af099b2652b2b', '0x8909dc15e40173ff4699343b6eb8132c65e18ec6']);
    expect(omegaPinnedVenues(8453)).toContain(B.swapRouter02);
  });
  it('ETH in through the Base SwapRouter02 passes every check; a Robinhood Chain venue fails it', () => {
    const ok = buildOmegaRouterSwap({ chainId: 8453, adapter: SR_B, account: USER, route: routeB([v3Leg(B.swapRouter02, [B.weth, USDC], [500])]), tokenIn: 'native', tokenOut: USDC, amountIn: 10n ** 16n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS, nonce: 1n });
    expect(ok.ok).toBe(true);
    expect(ok.tx.chainId).toBe(8453);
    expect(ok.tx.value).toBe(10n ** 16n);
    const bad = buildOmegaRouterSwap({ chainId: 8453, adapter: SR_B, account: USER, route: routeB([v3Leg(D.swapRouter02, [B.weth, USDC], [500])]), tokenIn: 'native', tokenOut: USDC, amountIn: 10n ** 16n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS, nonce: 1n });
    expect(bad.ok).toBe(false);
  });
  it('refuses a chain with no Omega swaps', () => {
    expect(() => buildOmegaRouterSwap({ chainId: 137, adapter: SR_B, account: USER, route: routeB([]), tokenIn: 'native', tokenOut: USDC, amountIn: 1n, feeBps: 30, deadline: nowS + 300n, nowSeconds: nowS })).toThrow(/not offered on chain 137/);
  });
});
