import { describe, expect, it } from 'vitest';
import { decodeFunctionData, getAddress, type Address } from 'viem';
import {
  UNIVERSAL_ADAPTER_ABI,
  UNIVERSAL_LEG_KIND,
  UniversalQuoteError,
  buildUniversalSwapTx,
  decodeV2Path,
  decodeV3Path,
  decodeV4Hops,
  encodeV3Path,
  ponsCurveLeg,
  universalFee,
  universalFeeSide,
  universalQuoteHash,
  v2Leg,
  v3Leg,
  v4Leg,
  validateUniversalQuote,
  type UniversalSwapQuoteStruct,
} from './universalSwap.ts';
import { sanitizeTokenText, shortAddress } from './anyToken.ts';
import { ponsCurveBlocker, ponsCurveBuyOut, ponsCurveSellOut, v2AmountOut, v4PoolAllowed, PONS_4663 } from './launchpads.ts';

// Synthetic addresses only.
const W = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Address;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Address;
const T1 = '0x1111111111111111111111111111111111111111' as Address;
const T2 = '0x2222222222222222222222222222222222222222' as Address;
const USER = '0x000000000000000000000000000000000000beef' as Address;
const ADAPTER = '0x00000000000000000000000000000000000a11ce' as Address;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as Address;
const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address;
const V2F = '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f' as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const NOW = 1_800_000_000n;
const isFee = (t: Address) => [W, USDG].includes(t.toLowerCase() as Address);

function quote(over: Partial<UniversalSwapQuoteStruct> = {}): UniversalSwapQuoteStruct {
  return { user: USER, tokenIn: W, tokenOut: T1, amountIn: 10n ** 16n, legs: [v3Leg(ROUTER, [W, T1], [100])], feeToken: W, feeBps: 30, minAmountOut: 1n, recipient: USER, nonce: 1n, deadline: NOW + 600n, ...over };
}

describe('universal swap: paths and legs', () => {
  it('round-trips a packed v3 path', () => {
    const p = encodeV3Path([W, T1, T2], [100, 3000]);
    expect(decodeV3Path(p)).toEqual({ tokens: [W, T1, T2], fees: [100, 3000] });
  });
  it('encodes v2 and curve legs the adapter can decode', () => {
    const l = v2Leg(V2F, [T1, W, T2]);
    expect(l.kind).toBe(UNIVERSAL_LEG_KIND.v2);
    expect(decodeV2Path(l.data)).toEqual([T1, W, T2].map((a) => getAddress(a)));
    const c = ponsCurveLeg(T2, '0x3333333333333333333333333333333333333333', W, T1);
    expect(c.kind).toBe(UNIVERSAL_LEG_KIND.venue);
  });
  it('picks the native side of a v4 ETH pool for WETH input', () => {
    const l = v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 100, tickSpacing: 1, hooks: ZERO }, W, T1, W);
    expect(decodeV4Hops(l.data)![0]!.zeroForOne).toBe(true);
    const s = v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 100, tickSpacing: 1, hooks: ZERO }, T1, W, W);
    expect(decodeV4Hops(s.data)![0]!.zeroForOne).toBe(false);
  });
});

describe('universal swap: fee placement', () => {
  it('input, then output, then middle', () => {
    expect(universalFeeSide(W, null, T1, isFee)).toEqual({ side: 'input', feeToken: W });
    expect(universalFeeSide(T1, null, USDG, isFee)).toEqual({ side: 'output', feeToken: USDG });
    expect(universalFeeSide(T1, W, T2, isFee)).toEqual({ side: 'middle', feeToken: W });
    expect(universalFeeSide(T1, T2, T1, isFee)).toBeNull();
    expect(universalFee(10_000n, 30)).toBe(30n);
    expect(universalFee(333n, 30)).toBe(0n);
  });
});

describe('universal swap: validation', () => {
  const o = { nowSeconds: NOW, isFeeAsset: isFee, adapter: ADAPTER, weth: W };
  it('accepts a normal quote', () => {
    expect(() => validateUniversalQuote(quote(), o)).not.toThrow();
  });
  const bad: [string, Partial<UniversalSwapQuoteStruct>, string][] = [
    ['min out 0', { minAmountOut: 0n }, 'min_amount_out_zero'],
    ['expired', { deadline: NOW - 1n }, 'deadline_passed'],
    ['deadline past app cap', { deadline: NOW + 3601n }, 'deadline_too_far'],
    ['fee above 1%', { feeBps: 101 }, 'fee_too_high'],
    ['wrong fee token', { feeToken: USDG }, 'fee_token'],
    ['recipient is a route contract', { recipient: ROUTER }, 'invalid_recipient'],
    ['recipient is the token', { recipient: T1 }, 'invalid_recipient'],
    ['v4 trap pool (80% fee)', { legs: [v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 800_000, tickSpacing: 200, hooks: ZERO }, W, T1, W)] }, 'route'],
    ['v4 dynamic fee without hook', { legs: [v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 0x800000, tickSpacing: 200, hooks: ZERO }, W, T1, W)] }, 'route'],
    ['v2 path not matching its leg', { legs: [{ ...v2Leg(V2F, [W, T2]), tokenOut: T1 }] }, 'route'],
    ['venue not deployed', { legs: [ponsCurveLeg(ZERO, '0x3333333333333333333333333333333333333333', W, T1)] }, 'route'],
    ['hook kind used as a leg', { legs: [{ ...v3Leg(ROUTER, [W, T1], [100]), kind: 3 as never }] }, 'route'],
  ];
  for (const [name, over, code] of bad) {
    it(`refuses: ${name}`, () => {
      try {
        validateUniversalQuote(quote(over), o);
        throw new Error('did not throw');
      } catch (e) {
        expect(e).toBeInstanceOf(UniversalQuoteError);
        expect((e as UniversalQuoteError).code).toBe(code);
      }
    });
  }
  it('refuses an unknown hook when the approved list is given', () => {
    const q = quote({ legs: [v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 0, tickSpacing: 200, hooks: '0x2c668601193e4a081dd82604785e436aff6a2acc' }, W, T1, W)] });
    expect(() => validateUniversalQuote(q, { ...o, approvedHooks: [PONS_4663.v3Hook] })).toThrow(/unknown hook/);
    const ok = quote({ legs: [v4Leg(PM, { currency0: ZERO, currency1: T1, fee: 0, tickSpacing: 200, hooks: PONS_4663.v3Hook }, W, T1, W)] });
    expect(() => validateUniversalQuote(ok, { ...o, approvedHooks: [PONS_4663.v3Hook] })).not.toThrow();
  });
});

describe('universal swap: EIP-712 and calldata', () => {
  it('matches the Solidity quoteHash vector (contracts/test/dex/OmegaUniversalSwapAdapter.t.sol)', () => {
    const q: UniversalSwapQuoteStruct = {
      user: USER, tokenIn: T1, tokenOut: T2, amountIn: 123456789n,
      legs: [v2Leg(V2F, [T1, W]), v4Leg(PM, { currency0: ZERO, currency1: T2, fee: 0, tickSpacing: 200, hooks: PONS_4663.v3Hook }, W, T2, W)],
      feeToken: W, feeBps: 30, minAmountOut: 1000n, recipient: USER, nonce: 77n, deadline: 1_900_000_000n,
    };
    expect(universalQuoteHash(ADAPTER, 4663, q)).toBe('0xd1fd6d7f6467fe9f1e762c106e9c1bab5c1ebdcaebb66dcf8c5c530ccc02967d');
  });
  it('builds swap calldata with value only when paying with ETH', () => {
    const q = quote();
    const tx = buildUniversalSwapTx({ adapter: ADAPTER, quote: q, payWithEth: true, weth: W, nowSeconds: NOW });
    expect(tx.value).toBe(q.amountIn);
    const d = decodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, data: tx.data });
    expect(d.functionName).toBe('swap');
    const t2 = buildUniversalSwapTx({ adapter: ADAPTER, quote: q, nowSeconds: NOW });
    expect(t2.value).toBe(0n);
  });
});

describe('launchpads: math and pool policy', () => {
  it('v2 formula', () => {
    expect(v2AmountOut(1000n, 1_000_000n, 1_000_000n)).toBe(996n);
    expect(v2AmountOut(0n, 1n, 1n)).toBe(0n);
  });
  it('Pons curve buy/sell (fees off input on buy, off output on sell)', () => {
    const l = { quoteReserve: 1_680_000_000_000_000_000n, tokenReserve: 10n ** 27n, feeBps: 100, creatorTaxBps: 0, snipeTaxBps: 0, sellableTokens: 714_285_714n * 10n ** 18n };
    // Research note: 0.001 ETH buy on a ~fresh curve (reserves 1.680000000000001366 ETH / ~1e27) gave
    // 588,938,661,146,109,376,981,774 tokens on chain; these rounded reserves must land within 1e-9 of that.
    const got = ponsCurveBuyOut(l, 10n ** 15n)!;
    const chain = 588_938_661_146_109_376_981_774n;
    expect((got > chain ? got - chain : chain - got) * 10n ** 9n < chain).toBe(true);
    expect(ponsCurveBuyOut({ ...l, sellableTokens: 1n }, 10n ** 15n)).toBeNull();
    const out = ponsCurveSellOut(l, 10n ** 24n);
    expect(out).toBeGreaterThan(0n);
  });
  it('curve blockers in plain words', () => {
    const base = { stack: 'v2' as const, token: T1, curve: T2, pairToken: ZERO, phase: 'curve' as const, creatorTaxBps: 0, feeBps: 100, readyToGraduate: false, snipeTaxBps: 0, quoteReserve: 1n, tokenReserve: 1n, sellableTokens: 1n, graduationThreshold: 1n, realQuoteReserve: 0n };
    expect(ponsCurveBlocker(base)).toBeNull();
    expect(ponsCurveBlocker({ ...base, snipeTaxBps: 9900 })).toMatch(/launch tax/);
    expect(ponsCurveBlocker({ ...base, readyToGraduate: true })).toMatch(/about to move/);
    expect(ponsCurveBlocker({ ...base, phase: 'pool' })).toMatch(/moved to its Uniswap pool/);
  });
  it('v4 pool policy matches the adapter', () => {
    expect(v4PoolAllowed(4663, { fee: 100, hooks: ZERO }).ok).toBe(true);
    expect(v4PoolAllowed(4663, { fee: 100_000, hooks: ZERO }).ok).toBe(true);
    expect(v4PoolAllowed(4663, { fee: 100_001, hooks: ZERO })).toEqual({ ok: false, reason: 'fee_too_high' });
    expect(v4PoolAllowed(4663, { fee: 0x800000, hooks: ZERO })).toEqual({ ok: false, reason: 'fee_too_high' });
    expect(v4PoolAllowed(4663, { fee: 0x800000, hooks: PONS_4663.v3Hook }).ok).toBe(true);
    expect(v4PoolAllowed(4663, { fee: 0, hooks: '0x2c668601193e4a081dd82604785e436aff6a2acc' })).toEqual({ ok: false, reason: 'unknown_hook' });
  });
});

describe('token text', () => {
  it('strips hidden characters and flags look-alikes', () => {
    const r = sanitizeTokenText('US​DG');
    expect(r.text).toBe('USDG');
    expect(r.hidden).toBe(true);
    expect(sanitizeTokenText('USDС').nonAscii).toBe(true); // Cyrillic С
    expect(sanitizeTokenText('x'.repeat(40)).truncated).toBe(true);
    expect(shortAddress(T1)).toBe('0x1111…1111');
  });
});
