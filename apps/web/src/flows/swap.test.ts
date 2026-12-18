import { describe, expect, it } from 'vitest';
import { QuoteSchema, type QuoteInput } from '@omega/domain';
import { buildExactApprovalTx } from '@omega/chain';
import { gasCheck, impactLevel, pairProblem, planSwap, quoteClock, slippageWarning, twapGate, type SwapQuote } from './swap.ts';
import { summarizeTwap } from '@omega/chain';
import { TOKENS_4663, tokenBySymbol } from './tokens.ts';

const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const USER = '0x1111111111111111111111111111111111111111' as const;
const USDG = TOKENS_4663[2]!;
const WETH = TOKENS_4663[1]!;
const ETH = TOKENS_4663[0]!;

function quote(over: Partial<QuoteInput> = {}, tokenIn = USDG, tokenOut = WETH): SwapQuote {
  const tok = (t: typeof USDG) => ({ chainId: 4663, address: t.address, symbol: t.symbol, decimals: t.decimals });
  const input: QuoteInput = {
    schemaVersion: 1,
    quoteId: 'univ3:4663:100:x',
    providerId: 'uniswap-v3',
    sourceChainId: 4663,
    destinationChainId: 4663,
    tokenIn: tok(tokenIn),
    tokenOut: tok(tokenOut),
    amountIn: '25000000',
    expectedAmountOut: '8000000000000000',
    minimumReceived: '7960000000000000',
    priceImpactBps: 3,
    slippageBps: 50,
    fees: [
      { kind: 'provider', label: 'LP', token: tok(tokenIn), amount: '2500', precision: 'exact' },
      { kind: 'network', label: 'Network', token: { chainId: 4663, address: 'native', symbol: 'ETH', decimals: 18 }, amount: '4000000000000', precision: 'maximum' },
      { kind: 'omega', label: 'Omega fee', token: tok(tokenIn), amount: '0', precision: 'exact' },
    ],
    createdAt: 1_000_000,
    expiresAt: 1_030_000,
    routeSteps: [{ index: 0, kind: 'swap', chainId: 4663, protocol: 'uniswap-v3', target: ROUTER, visibility: 'public' }],
    privacyMode: 'public',
    limitations: ['Public on-chain swap.'],
    target: ROUTER,
    expectedAction: { description: 'Swap', selector: '0x5ae401dc' },
    recipient: USER,
    ...(tokenIn.address !== 'native' ? { approval: { token: tok(tokenIn), spender: ROUTER, amount: '25000000' } } : {}),
    ...over,
  };
  const q = QuoteSchema.parse(input);
  return { quote: q, best: { fee: 100, pool: '0x0000000000000000000000000000000000000001', amountOut: q.expectedAmountOut, gasEstimate: 100_000n, sqrtPriceX96: 1n, initializedTicksCrossed: 1 }, tiers: [], twap: summarizeTwap([], 0), blockNumber: 100n, provider: 'rpc.test', observedAt: q.createdAt, readOnly: false };
}

describe('swap flow', () => {
  it('average-price gate: a move against the user needs “continue anyway”; unavailable or favourable moves do not block', () => {
    const base = { pool: '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a', tokenIn: WETH.address as `0x${string}`, tokenOut: USDG.address as `0x${string}`, fee: 500, thresholdBps: 200, windowSeconds: 1800 } as const;
    const against = summarizeTwap([{ ...base, status: 'warn', deviationBps: 450, userDeviationBps: -450, againstUser: true }], 0);
    const favour = summarizeTwap([{ ...base, status: 'warn', deviationBps: 450, userDeviationBps: 450, againstUser: false }], 0);
    const na = summarizeTwap([{ ...base, status: 'unavailable', reason: 'x' }], 0);
    expect(twapGate(against, false).allowed).toBe(false);
    expect(twapGate(against, false).reason).toMatch(/Continue anyway/);
    expect(twapGate(against, true).allowed).toBe(true);
    expect(twapGate(favour, false).allowed).toBe(true);
    expect(twapGate(na, false).allowed).toBe(true);
    expect(twapGate(undefined, false).allowed).toBe(true);
  });

  it('pairs distinct tokens on 4663 with a non-native output; unverified goes to the risk check, spam is refused', () => {
    expect(pairProblem(USDG, WETH)).toBeNull();
    expect(pairProblem(ETH, WETH)).toBe('same_token');
    expect(pairProblem(USDG, ETH)).toBeNull();
    expect(pairProblem({ ...USDG, verification: 'unverified' }, WETH)).toBeNull();
    expect(pairProblem({ ...USDG, verification: 'spam' }, WETH)).toBe('unusable');
    expect(pairProblem(USDG, { ...WETH, verification: 'unsupported' })).toBe('unusable');
    expect(pairProblem({ ...USDG, chainId: 1 }, WETH)).toBe('wrong_chain');
    expect(tokenBySymbol('USDG')?.decimals).toBe(6);
  });

  it('quote clock: fresh → stale (price age) → expired', () => {
    const q = quote().quote;
    expect(quoteClock(q, 1_005_000)).toMatchObject({ expired: false, stale: false, secondsLeft: 25 });
    expect(quoteClock(q, 1_016_000)).toMatchObject({ expired: false, stale: true });
    expect(quoteClock(q, 1_030_000)).toMatchObject({ expired: true, secondsLeft: 0, stale: false });
  });

  it('builds exact approval + swap and every cross-check passes', () => {
    const plan = planSwap(quote(), USER, 0n, 1_001_000);
    expect(plan.steps.map((s) => s.id)).toEqual(['approve', 'swap']);
    expect(plan.consistent).toBe(true);
    const approve = plan.steps[0]!;
    expect(approve.tx.to).toBe(USDG.address);
    expect(approve.tx.data).toBe(buildExactApprovalTx(USDG.address as `0x${string}`, ROUTER, 25_000_000n).data);
    expect(approve.analysis.findings.some((f) => f.category === 'unlimited_approval')).toBe(false);
    const swap = plan.steps[1]!;
    expect(swap.tx).toMatchObject({ to: ROUTER, value: 0n, chainId: 4663 });
    expect(swap.tx.data.startsWith('0x5ae401dc')).toBe(true);
    expect(swap.material).toMatchObject({ from: USER, to: ROUTER, recipient: USER, amountRaw: '25000000' });
  });

  it('skips the approval when the allowance already covers the amount; ETH input sends value', () => {
    expect(planSwap(quote(), USER, 25_000_000n, 1_001_000).steps.map((s) => s.id)).toEqual(['swap']);
    const ethPlan = planSwap(quote({ amountIn: '1000000000000000', approval: undefined, fees: quote().quote.fees.map((f) => ({ ...f, token: { ...f.token, address: f.token.address === 'native' ? 'native' : 'native', symbol: 'ETH', decimals: 18 }, amount: f.amount.toString() })) as QuoteInput['fees'] }, ETH, USDG), USER, undefined, 1_001_000);
    expect(ethPlan.steps).toHaveLength(1);
    expect(ethPlan.steps[0]!.tx.value).toBe(1_000_000_000_000_000n);
    expect(ethPlan.consistent).toBe(true);
  });

  it('USDG → plain ETH: one transaction, router keeps WETH and unwrapWETH9 pays the minimum to you; analyzer finds no wrong recipient', () => {
    const plan = planSwap(quote({}, USDG, ETH), USER, 25_000_000n, 1_001_000);
    expect(plan.steps.map((s) => s.id)).toEqual(['swap']);
    expect(plan.consistent).toBe(true);
    const swap = plan.steps[0]!;
    expect(swap.tx.value).toBe(0n);
    expect(swap.checks.map((c) => c.label)).toEqual([
      'Calls the verified Uniswap SwapRouter02',
      'The router keeps the WETH only to unwrap it',
      'ETH is paid out to you',
      'Amount in matches the quote',
      'Minimum received matches the quote (swap and ETH payout)',
      'Deadline equals the quote expiry',
      'Sends ETH only when ETH is the input',
    ]);
    expect(swap.analysis.findings.some((f) => f.category === 'unexpected_recipient')).toBe(false);
    // The unwrap must pay this account: a plan for someone else's quote is refused before building.
    expect(() => planSwap(quote({}, USDG, ETH), '0x2222222222222222222222222222222222222222', 0n, 1_001_000)).toThrow(/recipient/);
  });

  it('refuses to plan for a different account than the quote recipient', () => {
    expect(() => planSwap(quote(), '0x2222222222222222222222222222222222222222', 0n, 1_001_000)).toThrow(/recipient/);
  });

  it('slippage, impact and gas checks', () => {
    expect(slippageWarning(50)).toBe('ok');
    expect(slippageWarning(300)).toBe('high');
    expect(slippageWarning(0)).toBe('invalid');
    expect(slippageWarning(501)).toBe('invalid');
    expect(impactLevel(20)).toBe('low');
    expect(impactLevel(150)).toBe('notable');
    expect(impactLevel(800)).toBe('high');
    expect(gasCheck(10n, 4n, 5n)).toEqual({ ok: true, required: 9n, available: 10n });
    expect(gasCheck(8n, 4n, 5n).ok).toBe(false);
  });
});
