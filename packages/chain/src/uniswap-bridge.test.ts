import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionResult, type PublicClient } from 'viem';
import { createJob, materialDigest, transition, type Job } from '@omega/domain';
import {
  QUOTER_V2_ABI,
  SWAP_ROUTER02_ABI,
  UNISWAP_V3_DEPLOYMENTS,
  buildExactApprovalTx,
  buildExactInputSingleTx,
  minimumReceived,
  priceImpactBps,
  quoteUniswapV3ExactIn,
} from './uniswap.ts';
import { ARBSYS_ADDRESS, canonicalWithdrawalEvents, createCanonicalBridgeAdapter, earliestClaimTime, ARBSYS_ABI, PARTNER_BRIDGES } from './bridge.ts';
import { wrapReadClient } from './read.ts';

const D = UNISWAP_V3_DEPLOYMENTS[4663]!;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const USER = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
const POOL = ('0x' + '77'.repeat(20)) as `0x${string}`;
const Q96 = 1n << 96n;

function fakeClient(amountOutByFee: Record<number, bigint>): PublicClient {
  return {
    getBlockNumber: async () => 1_000n,
    getFeeHistory: async () => ({ baseFeePerGas: [20_000_000n, 20_000_000n], reward: [[0n]], oldestBlock: 999n, gasUsedRatio: [0.1] }),
    readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
      if (functionName === 'getPool') return amountOutByFee[args![2] as number] !== undefined ? POOL : '0x0000000000000000000000000000000000000000';
      if (functionName === 'liquidity') return 10n ** 18n;
      if (functionName === 'slot0') return [Q96, 0, 0, 0, 0, 0, true];
      throw new Error(functionName);
    },
    call: async ({ data }: { data: `0x${string}` }) => {
      const { args } = decodeFunctionData({ abi: QUOTER_V2_ABI, data });
      const out = amountOutByFee[args[0].fee];
      if (out === undefined) throw new Error('execution reverted');
      return { data: encodeFunctionResult({ abi: QUOTER_V2_ABI, functionName: 'quoteExactInputSingle', result: [out, Q96, 1, 100_000n] }) };
    },
  } as unknown as PublicClient;
}

describe('Uniswap v3 adapter', () => {
  it('picks the best tier and returns a validated §13.1 quote with exact approval', async () => {
    const rc = wrapReadClient(4663, fakeClient({ 500: 990n, 3000: 995n }), 'fake');
    const r = await quoteUniswapV3ExactIn(rc, { tokenIn: { address: USDG, symbol: 'USDG', decimals: 6 }, tokenOut: { address: D.weth, symbol: 'WETH', decimals: 18 }, amountIn: 1_000n, recipient: USER, slippageBps: 50, now: 0 });
    expect(r.best.fee).toBe(3000);
    expect(r.tiers).toHaveLength(2);
    expect(r.quote.expectedAmountOut).toBe(995n);
    expect(r.quote.minimumReceived).toBe(990n);
    expect(r.quote.expiresAt).toBe(30_000);
    expect(r.quote.approval?.amount).toBe(1_000n);
    expect(r.quote.approval?.spender).toBe(D.swapRouter02);
    expect(r.quote.privacyMode).toBe('public');
    expect(r.quote.fees.find((f) => f.kind === 'provider')?.amount).toBe(3n);
  });
  it('fails honestly when no pool exists', async () => {
    const rc = wrapReadClient(4663, fakeClient({}), 'fake');
    await expect(quoteUniswapV3ExactIn(rc, { tokenIn: { address: 'native', symbol: 'ETH', decimals: 18 }, tokenOut: { address: USDG, symbol: 'USDG', decimals: 6 }, amountIn: 1n, recipient: USER, slippageBps: 50 })).rejects.toThrow(/no Uniswap v3 pool/);
  });
  it('builds router calldata bound to recipient, minimum and deadline', async () => {
    const rc = wrapReadClient(4663, fakeClient({ 500: 10_000n }), 'fake');
    const { quote, best } = await quoteUniswapV3ExactIn(rc, { tokenIn: { address: 'native', symbol: 'ETH', decimals: 18 }, tokenOut: { address: USDG, symbol: 'USDG', decimals: 6 }, amountIn: 10n ** 15n, recipient: USER, slippageBps: 100, now: 1_700_000_000_000 });
    expect(quote.approval).toBeUndefined();
    const tx = buildExactInputSingleTx(4663, quote, best.fee);
    expect(tx.to).toBe(D.swapRouter02);
    expect(tx.value).toBe(10n ** 15n);
    const outer = decodeFunctionData({ abi: SWAP_ROUTER02_ABI, data: tx.data });
    expect(outer.functionName).toBe('multicall');
    expect(outer.args[0]).toBe(1_700_000_030n);
    const inner = decodeFunctionData({ abi: SWAP_ROUTER02_ABI, data: (outer.args[1] as `0x${string}`[])[0]! });
    const p = inner.args[0] as { recipient: string; amountOutMinimum: bigint; tokenIn: string };
    expect(p.recipient.toLowerCase()).toBe(USER);
    expect(p.amountOutMinimum).toBe(9_900n);
    expect(p.tokenIn.toLowerCase()).toBe(D.weth);
    expect(() => buildExactInputSingleTx(4663, { ...quote, target: USER }, 500)).toThrow(/verified SwapRouter02/);
    expect(() => buildExactInputSingleTx(4663, { ...quote, minimumReceived: 0n }, 500)).toThrow();
    expect(() => buildExactApprovalTx(USDG, D.swapRouter02, (1n << 256n) - 1n)).toThrow();
  });
  it('token → plain ETH: router keeps the WETH (ADDRESS_THIS) and unwrapWETH9 pays at least the minimum to the user', async () => {
    const rc = wrapReadClient(4663, fakeClient({ 500: 10n ** 15n }), 'fake');
    const { quote, best } = await quoteUniswapV3ExactIn(rc, { tokenIn: { address: USDG, symbol: 'USDG', decimals: 6 }, tokenOut: { address: 'native', symbol: 'ETH', decimals: 18 }, amountIn: 1_000_000n, recipient: USER, slippageBps: 50, now: 1_700_000_000_000 });
    expect(quote.tokenOut.address).toBe('native');
    expect(quote.approval?.spender).toBe(D.swapRouter02);
    const tx = buildExactInputSingleTx(4663, quote, best.fee);
    expect(tx.value).toBe(0n);
    const outer = decodeFunctionData({ abi: SWAP_ROUTER02_ABI, data: tx.data });
    const calls = outer.args[1] as `0x${string}`[];
    expect(calls).toHaveLength(2);
    const swap = decodeFunctionData({ abi: SWAP_ROUTER02_ABI, data: calls[0]! });
    const p = swap.args[0] as { recipient: string; tokenOut: string; amountOutMinimum: bigint };
    expect(p.recipient).toBe('0x0000000000000000000000000000000000000002');
    expect(p.tokenOut.toLowerCase()).toBe(D.weth);
    const unwrap = decodeFunctionData({ abi: SWAP_ROUTER02_ABI, data: calls[1]! });
    expect(unwrap.functionName).toBe('unwrapWETH9');
    expect(unwrap.args[0]).toBe(quote.minimumReceived);
    expect(String(unwrap.args[1]).toLowerCase()).toBe(USER);
  });
  it('price impact and minimum math is exact', () => {
    const a = '0x0000000000000000000000000000000000000001' as const;
    const b = '0x0000000000000000000000000000000000000002' as const;
    expect(priceImpactBps(a, b, 1_000n, 1_000n, Q96)).toBe(0);
    expect(priceImpactBps(a, b, 1_000n, 900n, Q96)).toBe(1_000);
    expect(priceImpactBps(b, a, 1_000n, 997n, 2n * Q96)).toBe(0); // spot out = 250, got more → 0
    expect(minimumReceived(10_000n, 0)).toBe(10_000n);
    expect(minimumReceived(10_000n, 10_000)).toBe(0n);
    expect(() => minimumReceived(1n, 10_001)).toThrow();
  });
});

describe('canonical bridge', () => {
  const adapter = createCanonicalBridgeAdapter();
  it('builds ArbSys.withdrawEth and gateway calldata', () => {
    const tx = adapter.buildSourceTx({ asset: 'native', amount: 5n, recipient: USER });
    expect(tx.to).toBe(ARBSYS_ADDRESS);
    expect(tx.value).toBe(5n);
    expect(decodeFunctionData({ abi: ARBSYS_ABI, data: tx.data }).args[0].toLowerCase()).toBe(USER);
    expect(tx.data.slice(0, 10)).toBe('0x25e16063');
    const erc = adapter.buildSourceTx({ asset: { l2Token: USDG, l1Token: USER }, amount: 5n, recipient: USER });
    expect(erc.value).toBe(0n);
    expect(() => adapter.buildSourceTx({ asset: 'native', amount: 0n, recipient: USER })).toThrow();
    // Across and Relay have adapters (pinned contracts); CCIP and Stargate have no adapter.
    expect(PARTNER_BRIDGES.filter((p) => p.status === 'local_implementation').map((p) => p.id)).toEqual(['across', 'relay']);
    expect(PARTNER_BRIDGES.filter((p) => p.status === 'blocked').every((p) => p.blockers.includes('B-006'))).toBe(true);
    expect(PARTNER_BRIDGES.filter((p) => p.id === 'across' || p.id === 'relay').every((p) => p.trustModel === 'intent_relayer')).toBe(true);
  });
  it('maps observations onto the domain bridge lifecycle', () => {
    const H = ('0x' + '12'.repeat(32)) as `0x${string}`;
    const material = { chainId: 4663, destinationChainId: 1, from: USER, to: ARBSYS_ADDRESS, assetId: '4663:native', amountRaw: '5' };
    let job: Job = createJob({ id: 'w', idempotencyKey: 'k'.repeat(16), kind: 'bridge', material, now: 0 });
    for (const e of [{ type: 'START_VALIDATION' }, { type: 'SIMULATED', block: 1n }, { type: 'OPEN_REVIEW' }, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }] as const) {
      const r = transition(job, e, 1);
      if (!r.ok) throw new Error(r.message);
      job = r.job;
    }
    const included = 1_000n;
    const events = canonicalWithdrawalEvents({ l2TxHash: H, l2Finalized: true, l2FinalizedBlock: 50n, l2IncludedAt: included, now: earliestClaimTime(included) });
    expect(events.map((e) => e.type)).toEqual(['SOURCE_SUBMITTED', 'SOURCE_FINALIZED', 'RELAYING', 'CLAIM_REQUIRED']);
    for (const e of events) {
      const r = transition(job, e, 2);
      if (!r.ok) throw new Error(r.message);
      job = r.job;
    }
    expect(job.state).toBe('claim_required');
    expect(canonicalWithdrawalEvents({ l2TxHash: H, l2Finalized: true, l2FinalizedBlock: 50n, l2IncludedAt: included, now: included + 10n }).map((e) => e.type)).toEqual(['SOURCE_SUBMITTED', 'SOURCE_FINALIZED', 'RELAYING']);
    expect(canonicalWithdrawalEvents({ l2TxHash: H, l2Reverted: true, now: 0n }).map((e) => e.type)).toEqual(['SOURCE_SUBMITTED', 'REVERTED']);
  });
});
