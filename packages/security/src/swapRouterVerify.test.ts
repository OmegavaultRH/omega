import { describe, expect, it } from 'vitest';
import { encodeFunctionData, type Address } from 'viem';
import { buildUniversalSwapTx, UNIVERSAL_ADAPTER_ABI, v3Leg, type UniversalSwapQuoteStruct } from '@omega/chain';
import { verifyUniversalSwapCall } from './universalSwapVerify.ts';
import { decodeCalldata } from './decode.ts';

// OmegaSwapRouter.swapToEth (contracts/src/dex/OmegaSwapRouter.sol): the same quote as swap, the WETH output paid as ETH.
// Synthetic addresses only (the router, user and token are not deployed anywhere).
const W = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Address;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Address;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as Address;
const SR = '0x0000000000000000000000000000000000005a11' as Address;
const USER = '0x000000000000000000000000000000000000beef' as Address;
const nowS = 1_800_000_000n;
const q: UniversalSwapQuoteStruct = { user: USER, tokenIn: USDG, tokenOut: W, amountIn: 100_000_000n, legs: [v3Leg(ROUTER, [USDG, W], [500])], feeToken: USDG, feeBps: 30, minAmountOut: 10n ** 15n, recipient: USER, nonce: 1n, deadline: nowS + 600n };
const exp = { chainId: 4663, adapter: SR, user: USER, tokenIn: USDG, tokenOut: W, amountIn: q.amountIn, minAmountOut: q.minAmountOut, feeBps: 30, payWithEth: false, receiveEth: true, allowedVenues: [ROUTER], weth: W, nowSeconds: nowS, isFeeAsset: (t: Address) => [W, USDG].includes(t) };
const raw = (fn: 'swap' | 'swapToEth') => ({ chainId: 4663, to: SR, data: fn === 'swap' ? encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [q as never, '0x'] }) : encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swapToEth', args: [q as never] }), value: 0n });

describe('swap router: ETH out (swapToEth)', () => {
  it('the builder encodes swapToEth for a WETH output and refuses it otherwise', () => {
    const tx = buildUniversalSwapTx({ adapter: SR, quote: q, receiveEth: true, weth: W, nowSeconds: nowS });
    expect(tx.data.slice(0, 10)).toBe(raw('swapToEth').data.slice(0, 10));
    expect(tx.value).toBe(0n);
    expect(() => buildUniversalSwapTx({ adapter: SR, quote: { ...q, tokenOut: USDG, tokenIn: W, feeToken: W, legs: [v3Leg(ROUTER, [W, USDG], [500])] }, receiveEth: true, weth: W, nowSeconds: nowS })).toThrow(/WETH as the output/);
    expect(() => buildUniversalSwapTx({ adapter: SR, quote: q, receiveEth: true, signature: '0x1234', weth: W, nowSeconds: nowS })).toThrow(/send the swap yourself/);
  });
  it('decodes swapToEth as a universal swap paying out ETH', () => {
    const d = decodeCalldata(SR, raw('swapToEth').data, 0n);
    expect(d.kind).toBe('swap');
    expect((d.args as { receiveEth?: boolean }).receiveEth).toBe(true);
    expect(d.recipient).toBe(USER);
    expect(d.amountMin).toBe(q.minAmountOut);
  });
  it('accepts what the user reviewed, and catches ETH / WETH swapped for each other', () => {
    expect(verifyUniversalSwapCall(raw('swapToEth'), exp).problems).toEqual([]);
    expect(verifyUniversalSwapCall(raw('swap'), exp).problems.join(' ')).toMatch(/pay out WETH, not ETH/);
    expect(verifyUniversalSwapCall(raw('swapToEth'), { ...exp, receiveEth: false }).problems.join(' ')).toMatch(/pay out ETH, not the token/);
  });
});
