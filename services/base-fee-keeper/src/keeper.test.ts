import { describe, expect, it } from 'vitest';
import { decodeFunctionData, getAddress, type Address, type Hex, type PublicClient } from 'viem';
import { FORWARDER_ABI } from './abi.ts';
import { baseFeeContracts, FEE_ASSETS, KeeperEnv, NATIVE, PINS, policyFromEnv } from './config.ts';
import { sinkReceiptKey } from './chain.ts';
import { settlementIdFor } from './decide.ts';
import { runOnce, status, type Submitter, type TxRequest } from './keeper.ts';
import { quoteFromResponse, QuoteRefused, type KeeperQuote } from './quote.ts';
import { emptyState } from './state.ts';

const C = baseFeeContracts();
const USDC = FEE_ASSETS[2]!;
const NOW = 1_800_000_000;
const PID = `0x${'ab'.repeat(32)}` as Hex;

interface Receipt { asset: Address; timestamp: bigint; status: number; amount: bigint }

/** A tiny in-memory Base: forwarder immutables, two sinks, FeeCollector receipts, balances. */
function fakeChain(o: { sinkUsdc?: bigint; receipts?: Record<string, Receipt>; flushCount?: number; destinationSink?: Address; forwarderUsdc?: bigint; inflightMined?: boolean } = {}) {
  const receipts = o.receipts ?? {};
  const outputs: Record<string, Address> = Object.fromEntries(FEE_ASSETS.map((a) => [a.address.toLowerCase(), getAddress(a.outputToken)]));
  const fwd: Record<string, unknown> = { COLLECTOR: C.feeCollector, SPOKE_POOL: PINS.acrossSpokePoolBase, DESTINATION_CHAIN_ID: 4663n, DESTINATION_SINK: o.destinationSink ?? PINS.robinhoodPaymentsSink, REFUND_WINDOW: 3600n, MAX_BRIDGE_FEE_BPS: 50, MAX_FILL_WINDOW: 21600, MAX_QUOTE_AGE: 1800 };
  const client = {
    async readContract({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) {
      const a = address.toLowerCase();
      if (a === C.feeForwarder.toLowerCase()) return functionName === 'outputTokenFor' ? outputs[String(args![0]).toLowerCase()] : fwd[functionName];
      if (a === C.feeCollector.toLowerCase()) {
        if (functionName === 'router') return C.feeForwarder;
        if (functionName === 'getReceipt') return receipts[String(args![0]).toLowerCase()] ?? { asset: '0x0000000000000000000000000000000000000000', timestamp: 0n, status: 0, amount: 0n };
        if (functionName === 'totals') {
          const pending = Object.values(receipts).filter((r) => r.status === 1 && r.asset.toLowerCase() === String(args![0]).toLowerCase()).reduce((s, r) => s + r.amount, 0n);
          return { received: pending, refunded: 0n, settled: 0n, pending };
        }
      }
      if (C.sinks.some((s) => s.address.toLowerCase() === a)) {
        if (functionName === 'PRODUCT_ID') return PID;
        if (functionName === 'flushCount') return a === C.sinks[0]!.address.toLowerCase() ? BigInt(o.flushCount ?? 0) : 0n;
      }
      if (functionName === 'balanceOf') {
        const who = String(args![0]).toLowerCase();
        if (a === USDC.address.toLowerCase() && who === C.sinks[0]!.address.toLowerCase()) return o.sinkUsdc ?? 0n;
        if (a === USDC.address.toLowerCase() && who === C.feeForwarder.toLowerCase()) return o.forwarderUsdc ?? 0n;
        return 0n;
      }
      throw new Error(`unexpected read ${address}.${functionName}`);
    },
    getBalance: async () => 0n,
    getBlock: async () => ({ number: 73_200_000n, timestamp: BigInt(NOW) }),
    getBlockNumber: async () => 73_200_000n,
    getGasPrice: async () => 10_000_000n,
    getLogs: async () => [],
    getTransactionReceipt: async () => (o.inflightMined ? { status: 'success' } : null),
  };
  return client as unknown as PublicClient;
}

function recorder(): Submitter & { sent: TxRequest[] } {
  const sent: TxRequest[] = [];
  return { mode: 'dry-run', from: '0x000000000000000000000000000000000000dEaD', sent, submit: async (tx) => (sent.push(tx), { kind: 'printed' }) };
}

const goodQuote = (amount: bigint): KeeperQuote => ({ outputAmount: amount - amount / 1000n, exclusiveRelayer: '0x394311A6Aaa0D8E3411D8b62DE4578D41322d1bD', quoteTimestamp: NOW - 30, fillDeadline: NOW + 7200, exclusivityDeadline: 3, minDeposit: 500_000n, maxDeposit: 10n ** 12n });
const policy = policyFromEnv(KeeperEnv.parse({}));

describe('runOnce', () => {
  it('flushes a sink, settles receipts past the window, and builds the exact forwarder call', async () => {
    const k1 = sinkReceiptKey(PID, C.sinks[0]!.address, 1).toLowerCase();
    const k2 = sinkReceiptKey(PID, C.sinks[0]!.address, 2).toLowerCase();
    const receipts = { [k1]: { asset: USDC.address, timestamp: BigInt(NOW - 7200), status: 1, amount: 30_000_000n }, [k2]: { asset: USDC.address, timestamp: BigInt(NOW - 100), status: 1, amount: 5_000_000n } };
    const sub = recorder();
    const state = emptyState(0n);
    const asked: bigint[] = [];
    const rep = await runOnce({ client: fakeChain({ sinkUsdc: 2_000_000n, receipts, flushCount: 2 }), contracts: C, policy, submitter: sub, state, skipLogScan: true, getQuote: async (_a, amt) => (asked.push(amt), goodQuote(amt)), getStatus: async () => ({ status: 'pending', observedAt: 0, source: 't' }) });
    expect(sub.sent.map((t) => t.label)).toEqual(['flush payments USDC', `settleAndBridge ${USDC.address}`]);
    expect(asked).toEqual([30_000_000n]); // only the receipt past the refund window
    const d = decodeFunctionData({ abi: FORWARDER_ABI, data: sub.sent[1]!.data });
    expect(d.functionName).toBe('settleAndBridge');
    const [asset, keys, notAfter, sid, q] = d.args as unknown as [Address, Hex[], bigint, bigint, { outputAmount: bigint; fillDeadline: number }];
    expect(asset).toBe(USDC.address);
    expect(keys).toEqual([k1]);
    expect(notAfter).toBe(BigInt(NOW - 7200));
    expect(sid).toBe(settlementIdFor(USDC.address, [k1 as Hex]));
    expect(q.outputAmount).toBe(29_970_000n);
    expect(sub.sent[1]!.to).toBe(C.feeForwarder);
    expect(rep.waiting.some((w) => w.asset === 'USDC' && /refund window/.test(w.reason))).toBe(false);
    expect(state.openKeys.sort()).toEqual([k1, k2].sort());
  });

  it('does not bridge below the minimum batch (dust waits)', async () => {
    const k1 = sinkReceiptKey(PID, C.sinks[0]!.address, 1).toLowerCase();
    const sub = recorder();
    const rep = await runOnce({ client: fakeChain({ receipts: { [k1]: { asset: USDC.address, timestamp: BigInt(NOW - 7200), status: 1, amount: 3_000_000n } }, flushCount: 1 }), contracts: C, policy, submitter: sub, state: emptyState(0n), skipLogScan: true, getQuote: async () => { throw new Error('must not quote'); }, getStatus: async () => ({ status: 'pending', observedAt: 0, source: 't' }) });
    expect(sub.sent).toHaveLength(0);
    expect(rep.waiting.find((w) => w.asset === 'USDC')!.reason).toMatch(/below the minimum batch/);
  });

  it('refuses a quote outside the bounds and sends nothing', async () => {
    const k1 = sinkReceiptKey(PID, C.sinks[0]!.address, 1).toLowerCase();
    const sub = recorder();
    const rep = await runOnce({ client: fakeChain({ receipts: { [k1]: { asset: USDC.address, timestamp: BigInt(NOW - 7200), status: 1, amount: 100_000_000n } }, flushCount: 1 }), contracts: C, policy, submitter: sub, state: emptyState(0n), skipLogScan: true, getQuote: async (_a, amt) => ({ ...goodQuote(amt), outputAmount: amt - amt / 100n }), getStatus: async () => ({ status: 'pending', observedAt: 0, source: 't' }) });
    expect(sub.sent).toHaveLength(0);
    expect(rep.actions[0]).toMatchObject({ step: 'settleAndBridge', result: 'skipped' });
    expect(rep.actions[0]!.reason).toMatch(/OutputTooLow/);
  });

  it('is idempotent: a batch in flight is not sent again; settled receipts are forgotten', async () => {
    const k1 = sinkReceiptKey(PID, C.sinks[0]!.address, 1).toLowerCase() as Hex;
    const receipts = { [k1]: { asset: USDC.address, timestamp: BigInt(NOW - 7200), status: 1, amount: 100_000_000n } };
    const state = emptyState(0n);
    state.inflight.push({ txHash: `0x${'11'.repeat(32)}`, kind: 'settleAndBridge', ref: settlementIdFor(USDC.address, [k1]).toString(), sentAt: Math.floor(Date.now() / 1000) });
    const sub = recorder();
    const deps = { contracts: C, policy, submitter: sub, state, skipLogScan: true, getQuote: async (_a: unknown, amt: bigint) => goodQuote(amt), getStatus: async () => ({ status: 'pending' as const, observedAt: 0, source: 't' }) };
    const rep = await runOnce({ ...deps, client: fakeChain({ receipts, flushCount: 1 }) });
    expect(sub.sent).toHaveLength(0);
    expect(rep.actions[0]!.reason).toMatch(/already in flight/);
    // Mined since: the receipt is now Settled on chain → dropped, nothing to do.
    receipts[k1]!.status = 2;
    const rep2 = await runOnce({ ...deps, client: fakeChain({ receipts, flushCount: 1, inflightMined: true }) });
    expect(sub.sent).toHaveLength(0);
    expect(rep2.actions).toHaveLength(0);
    expect(state.openKeys).toEqual([]);
    expect(state.inflight).toEqual([]);
    expect(state.sinkFlushes[C.sinks[0]!.address.toLowerCase()]).toBe(1);
  });

  it('bridges a forwarder balance (an Across refund) with bridgeBalance', async () => {
    const sub = recorder();
    await runOnce({ client: fakeChain({ forwarderUsdc: 40_000_000n }), contracts: C, policy, submitter: sub, state: emptyState(0n), skipLogScan: true, getQuote: async (_a, amt) => goodQuote(amt), getStatus: async () => ({ status: 'pending', observedAt: 0, source: 't' }) });
    expect(sub.sent).toHaveLength(1);
    expect(decodeFunctionData({ abi: FORWARDER_ABI, data: sub.sent[0]!.data }).functionName).toBe('bridgeBalance');
  });

  it('refuses to run against a forwarder that bridges anywhere else', async () => {
    await expect(runOnce({ client: fakeChain({ destinationSink: '0x000000000000000000000000000000000000bEEF' }), contracts: C, policy, submitter: recorder(), state: emptyState(0n), skipLogScan: true })).rejects.toThrow(/does not match the pins/);
  });

  it('status is read-only (state untouched) and reports per asset', async () => {
    const k1 = sinkReceiptKey(PID, C.sinks[0]!.address, 1).toLowerCase();
    const state = emptyState(0n);
    const s = await status({ client: fakeChain({ sinkUsdc: 1_500_000n, receipts: { [k1]: { asset: USDC.address, timestamp: BigInt(NOW - 7200), status: 1, amount: 30_000_000n } }, flushCount: 1 }), contracts: C, policy, state, skipLogScan: true, getStatus: async () => ({ status: 'pending', observedAt: 0, source: 't' }) });
    expect(s.assets.find((a) => a.asset === 'USDC')).toMatchObject({ paymentsSink: '1.5', collectorPending: '30', releasableNow: '30', inRefundWindow: '0', arrivesAs: 'USDG on Robinhood Chain' });
    expect(state).toEqual(emptyState(0n));
  });
});

describe('quoteFromResponse', () => {
  // Captured from https://app.across.to/api/suggested-fees for 20 USDC Base → Robinhood Chain (2026-12-21).
  const raw = { estimatedFillTimeSec: 0, timestamp: '1797823835', isAmountTooLow: false, quoteBlock: '26676080', exclusiveRelayer: '0x394311A6Aaa0D8E3411D8b62DE4578D41322d1bD', exclusivityDeadline: 3, spokePoolAddress: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64', destinationSpokePoolAddress: '0xD29C85F15DF544bA632C9E25829fd29d767d7978', totalRelayFee: { pct: '894400000000000', total: '17884' }, relayerCapitalFee: { pct: '100000000000000', total: '2000' }, relayerGasFee: { pct: '294400000000000', total: '5888' }, lpFee: { pct: '0', total: '0' }, limits: { minDeposit: '500111', maxDeposit: '145765467450', maxDepositInstant: '145765467450' }, fillDeadline: '1797831035', outputAmount: '19982116', inputToken: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6, chainId: 8453 }, outputToken: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG', decimals: 6, chainId: 4663 }, id: 'snm8h-1797824134935-02078b7b6ccf' };
  const ctx = { forwarder: C.feeForwarder, spokePool: PINS.acrossSpokePoolBase, destinationSink: PINS.robinhoodPaymentsSink, outputToken: getAddress(USDC.outputToken) };

  it('takes the numbers of a real USDC → USDG answer', () => {
    const q = quoteFromResponse(USDC, 20_000_000n, ctx, raw);
    expect(q).toMatchObject({ outputAmount: 19_982_116n, quoteTimestamp: 1797823835, fillDeadline: 1797831035, exclusivityDeadline: 3 });
  });
  it('refuses another SpokePool, another output token, or an amount below the Across minimum', () => {
    expect(() => quoteFromResponse(USDC, 20_000_000n, ctx, { ...raw, spokePoolAddress: '0x000000000000000000000000000000000000bEEF' })).toThrow(QuoteRefused);
    expect(() => quoteFromResponse(USDC, 20_000_000n, ctx, { ...raw, outputToken: { ...raw.outputToken, address: '0x000000000000000000000000000000000000bEEF' } })).toThrow(QuoteRefused);
    expect(() => quoteFromResponse(USDC, 400_000n, ctx, raw)).toThrow(/minimum/);
    expect(() => quoteFromResponse(USDC, 20_000_000n, ctx, { ...raw, isAmountTooLow: true })).toThrow(/minimum/);
  });
  it('uses NATIVE for ETH receipts', () => {
    expect(FEE_ASSETS[0]!.address).toBe(NATIVE);
  });
});
