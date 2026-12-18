import { describe, expect, it } from 'vitest';
import { decodeFunctionData, hashTypedData, type Address } from 'viem';
import {
  OMEGA_SWAP_ADAPTER_ABI,
  OMEGA_SWAP_MAX_DEADLINE_SECONDS,
  OMEGA_SWAP_QUOTE_TYPES,
  OmegaSwapQuoteError,
  buildOmegaSwapTx,
  buildOmegaSwapTypedData,
  omegaSwapFee,
  validateOmegaSwapQuote,
  type OmegaSwapQuote,
} from './index.ts';

// Synthetic demo addresses only.
const ADAPTER = '0x000000000000000000000000000000000000ad01' as Address;
const COLLECTOR = '0x000000000000000000000000000000000000c011' as Address;
const NOW = 1_800_000_000n;

function quote(over: Partial<OmegaSwapQuote> = {}): OmegaSwapQuote {
  const amountIn = over.amountIn ?? 1_000_000n;
  const feeBps = over.feeBps ?? 30;
  return {
    user: '0x000000000000000000000000000000000000de30',
    router: '0x000000000000000000000000000000000000a001',
    tokenIn: '0x0000000000000000000000000000000000001111',
    tokenOut: '0x0000000000000000000000000000000000002222',
    poolFee: 500,
    amountIn,
    feeBps,
    feeAmount: omegaSwapFee(amountIn, feeBps),
    minAmountOut: 990n,
    recipient: '0x000000000000000000000000000000000000de30',
    nonce: 7n,
    deadline: NOW + 120n,
    ...over,
  };
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof OmegaSwapQuoteError) return e.code;
    throw e;
  }
  return undefined;
}

describe('RT-DEX-06: slippage and deadline guards', () => {
  it('refuses minAmountOut = 0 in validation, calldata and typed data', () => {
    const q = quote({ minAmountOut: 0n });
    expect(code(() => validateOmegaSwapQuote(q, { nowSeconds: NOW }))).toBe('min_amount_out_zero');
    expect(code(() => buildOmegaSwapTx({ adapter: ADAPTER, quote: q, nowSeconds: NOW }))).toBe('min_amount_out_zero');
    expect(code(() => buildOmegaSwapTypedData({ adapter: ADAPTER, chainId: 46630, quote: q, nowSeconds: NOW }))).toBe('min_amount_out_zero');
    expect(code(() => validateOmegaSwapQuote(quote({ minAmountOut: 1n }), { nowSeconds: NOW }))).toBeUndefined();
  });

  it('refuses deadlines more than 30 minutes out, accepts exactly 30 minutes', () => {
    expect(OMEGA_SWAP_MAX_DEADLINE_SECONDS).toBe(1800n);
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: NOW + 1800n }), { nowSeconds: NOW }))).toBeUndefined();
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: NOW + 1801n }), { nowSeconds: NOW }))).toBe('deadline_too_far');
    // The PoC quote: deadline 2^64 − 1.
    const far = quote({ deadline: (1n << 64n) - 1n });
    expect(code(() => buildOmegaSwapTx({ adapter: ADAPTER, quote: far, nowSeconds: NOW }))).toBe('deadline_too_far');
    expect(code(() => buildOmegaSwapTypedData({ adapter: ADAPTER, chainId: 46630, quote: far, nowSeconds: NOW }))).toBe('deadline_too_far');
  });

  it('refuses a deadline in the past, accepts deadline == now (inclusive on chain)', () => {
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: NOW - 1n }), { nowSeconds: NOW }))).toBe('deadline_passed');
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: NOW }), { nowSeconds: NOW }))).toBeUndefined();
  });

  it('uses the local clock when nowSeconds is omitted', () => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: now + 60n })))).toBeUndefined();
    expect(code(() => validateOmegaSwapQuote(quote({ deadline: now + 3600n })))).toBe('deadline_too_far');
  });
});

describe('mirrors of the adapter static checks', () => {
  it('fee formula, tokens, recipient, ranges', () => {
    const o = { nowSeconds: NOW, adapter: ADAPTER, collector: COLLECTOR };
    expect(code(() => validateOmegaSwapQuote(quote({ feeAmount: 1n }), o))).toBe('fee_mismatch');
    expect(code(() => validateOmegaSwapQuote(quote(), { ...o, expectedFeeBps: 25 }))).toBe('fee_mismatch');
    expect(code(() => validateOmegaSwapQuote(quote({ amountIn: 0n, feeAmount: 0n }), o))).toBe('zero_amount');
    const q = quote();
    expect(code(() => validateOmegaSwapQuote({ ...q, tokenOut: q.tokenIn }, o))).toBe('invalid_tokens');
    for (const r of ['0x0000000000000000000000000000000000000002', ADAPTER, COLLECTOR, q.router, q.tokenIn] as Address[]) {
      expect(code(() => validateOmegaSwapQuote({ ...q, recipient: r }, o))).toBe('invalid_recipient');
    }
    expect(code(() => validateOmegaSwapQuote({ ...q, user: '0x1234' as Address }, o))).toBe('invalid_address');
    expect(code(() => validateOmegaSwapQuote(quote({ poolFee: 1 << 24 }), o))).toBe('out_of_range');
    expect(code(() => validateOmegaSwapQuote(quote({ minAmountOut: -1n }), o))).toBe('out_of_range');
  });
});

describe('calldata and typed data', () => {
  it('encodes swap(q, signature) with the adapter selector and round-trips', () => {
    const q = quote();
    const tx = buildOmegaSwapTx({ adapter: ADAPTER, quote: q, nowSeconds: NOW, signature: '0xabcd' });
    expect(tx.data.slice(0, 10)).toBe('0xcda70c80'); // forge inspect OmegaSwapFeeAdapter methodIdentifiers
    expect(tx.value).toBe(0n);
    expect(tx.to.toLowerCase()).toBe(ADAPTER);
    const d = decodeFunctionData({ abi: OMEGA_SWAP_ADAPTER_ABI, data: tx.data });
    expect(d.args[0]).toMatchObject({ amountIn: q.amountIn, minAmountOut: q.minAmountOut, deadline: q.deadline, nonce: q.nonce });
    expect(d.args[1]).toBe('0xabcd');
    expect(buildOmegaSwapTx({ adapter: ADAPTER, quote: q, nowSeconds: NOW }).data.endsWith('0'.repeat(64))).toBe(true);
  });

  it('typed data matches the adapter QUOTE_TYPEHASH and domain', () => {
    const typeString = `SwapQuote(${OMEGA_SWAP_QUOTE_TYPES.SwapQuote.map((f) => `${f.type} ${f.name}`).join(',')})`;
    expect(typeString).toBe(
      'SwapQuote(address user,address router,address tokenIn,address tokenOut,uint24 poolFee,uint256 amountIn,uint16 feeBps,uint256 feeAmount,uint256 minAmountOut,address recipient,uint256 nonce,uint64 deadline)',
    );
    const td = buildOmegaSwapTypedData({ adapter: ADAPTER, chainId: 46630, quote: quote(), nowSeconds: NOW });
    expect(td.domain).toMatchObject({ name: 'OmegaSwapFeeAdapter', version: '0', chainId: 46630 });
    // Expected digest computed independently with `cast keccak` / `cast abi-encode` from the adapter's
    // quoteHash formula: keccak256(0x1901 ‖ domainSeparator ‖ structHash), domain ("OmegaSwapFeeAdapter", "0").
    expect(hashTypedData(td)).toBe('0x6647025a9c80a59916ea625c2b3527cb5026b558e8db302b2ddbe190cc95d5d5');
  });
});
