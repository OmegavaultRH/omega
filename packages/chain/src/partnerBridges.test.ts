import { getAddress } from 'viem';
/**
 * Across / Relay bridge adapters and swap quote comparison, against recorded API answers (fixtures/partner/*.json).
 * Fixtures were recorded 2026-12-14 with the synthetic user 0x…dEaD; real transaction hashes were replaced.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, pad, parseAbi, type PublicClient } from 'viem';
import {
  ACROSS_SPOKE_POOLS,
  ACROSS_SPOKE_POOL_ABI,
  AcrossTargetMismatchError,
  acrossFeesUrl,
  acrossQuoteFromResponse,
  acrossFlooredOutput,
  ACROSS_MIN_FEE_BPS,
  acrossStatusFromResponse,
  bridgeTokenPair,
  bridgeAssetsTo,
  buildAcrossApproval,
  buildAcrossDeposit,
  bytes32ToAddress,
  parseAcrossDeposits,
  quoteAcross,
  type FetchLike,
  type PartnerBridgeRequest,
} from './across.ts';
import { RELAY_DEPLOYMENTS, RelayTargetMismatchError, decodeRelayDepositCall, relayQuoteBody, relayQuoteFromResponse, relayStatusFromResponse } from './relay.ts';
import { AGGREGATOR_ROUTERS, compareSwapQuotes, diffBps, kyberQuoteFromResponse, paraswapQuoteFromResponse, quoteKyberSwap, quoteUniswapV4, V4_QUOTER_ABI, type AltQuoteRequest } from './aggregators.ts';
import { wrapReadClient } from './read.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/partner/${n}`, import.meta.url), 'utf8'));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const OTHER = '0x00000000000000000000000000000000000000b0' as const;
const NOW_ACROSS = 1797277600_000; // fixture timestamp 1797277571, fillDeadline 1797284771
const NOW_RELAY = 1797277760_000;
const WETH_4663 = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

const ethReq: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 100000000000000000n, depositor: DEAD, recipient: DEAD };

describe('Across adapter', () => {
  it('turns the recorded suggested-fees answer into a checked quote', () => {
    const q = acrossQuoteFromResponse(ethReq, fx('across-suggested-fees-weth-4663-1.json'), NOW_ACROSS);
    expect(q.spokePool).toBe(ACROSS_SPOKE_POOLS[4663]!.address);
    expect(q.outputAmount).toBe(99868733274651514n);
    expect(q.totalFee).toBe(131266725348486n);
    expect(q.fees.relayerCapital + q.fees.relayerGas + q.fees.lp).toBe(q.totalFee);
    expect(q.feeFloorTopUp).toBe(0n);
    expect(q.estimatedFillTimeSec).toBe(7);
    expect(q.native).toBe(true);
    expect(q.inputToken).toBe(WETH_4663);
    expect(q.outputToken).toBe('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');
  });

  it('raises an Across fee below the floor from Robinhood Chain so relayers fill it (2026-12-20 stuck deposit)', () => {
    // The stuck deposit: 1.136418 WETH quoted at 0.0001015 fee (0.009%). The floor (5 bps) asks for less output.
    const amount = 1136418465648176805n;
    const raw = clone(fx('across-suggested-fees-weth-4663-1.json'));
    raw.outputAmount = '1136316962683986221';
    const q = acrossQuoteFromResponse({ ...ethReq, amount }, raw, NOW_ACROSS);
    const minFee = (amount * 5n + 9_999n) / 10_000n;
    expect(q.outputAmount).toBe(amount - minFee);
    expect(q.totalFee).toBe(minFee);
    expect(q.feeFloorTopUp).toBe(1136316962683986221n - (amount - minFee));
    expect(acrossFlooredOutput(4663, amount, 1136316962683986221n)).toBe(q.outputAmount);
    // A quote already above the floor is left alone; routes without a floor are left alone.
    expect(acrossFlooredOutput(4663, 100000000000000000n, 99868733274651514n)).toBe(99868733274651514n);
    expect(acrossFlooredOutput(1, amount, 1136316962683986221n)).toBe(1136316962683986221n);
    expect(ACROSS_MIN_FEE_BPS[4663]).toBe(5);
  });

  it('builds depositV3 itself, bound to the request, for the pinned SpokePool', () => {
    const q = acrossQuoteFromResponse(ethReq, fx('across-suggested-fees-weth-4663-1.json'), NOW_ACROSS);
    const tx = buildAcrossDeposit(q, NOW_ACROSS);
    expect(tx.to).toBe(ACROSS_SPOKE_POOLS[4663]!.address);
    expect(tx.chainId).toBe(4663);
    expect(tx.value).toBe(ethReq.amount);
    expect(tx.data.slice(0, 10)).toBe('0x7b939232');
    const d = decodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, data: tx.data });
    expect(d.functionName).toBe('depositV3');
    const a = d.args as readonly unknown[];
    expect(String(a[0]).toLowerCase()).toBe(DEAD.toLowerCase());
    expect(String(a[1]).toLowerCase()).toBe(DEAD.toLowerCase());
    expect(a[4]).toBe(ethReq.amount);
    expect(a[5]).toBe(99868733274651514n);
    expect(a[6]).toBe(1n);
    expect(a[11]).toBe('0x');
    expect(buildAcrossApproval(q)).toBeNull();
    expect(() => buildAcrossDeposit(q, q.expiresAt)).toThrow(/expired/);
  });

  it('refuses an API answer that names another SpokePool (pinned target)', () => {
    const raw = clone(fx('across-suggested-fees-weth-4663-1.json'));
    raw.spokePoolAddress = '0x00000000000000000000000000000000000000a1';
    expect(() => acrossQuoteFromResponse(ethReq, raw, NOW_ACROSS)).toThrow(AcrossTargetMismatchError);
    const raw2 = clone(fx('across-suggested-fees-weth-4663-1.json'));
    raw2.destinationSpokePoolAddress = '0x00000000000000000000000000000000000000a2';
    expect(() => acrossQuoteFromResponse(ethReq, raw2, NOW_ACROSS)).toThrow(AcrossTargetMismatchError);
  });

  it('refuses mismatched tokens, low amounts, high fees and stale deadlines', () => {
    const t = (patch: (r: any) => void, now = NOW_ACROSS) => {
      const raw = clone(fx('across-suggested-fees-weth-4663-1.json'));
      patch(raw);
      return () => acrossQuoteFromResponse(ethReq, raw, now);
    };
    expect(t((r) => (r.outputToken.address = USDG))).toThrow(/output token/);
    expect(t((r) => (r.inputToken.chainId = 1))).toThrow(/input token/);
    expect(t((r) => (r.isAmountTooLow = true))).toThrow(/minimum/);
    expect(t((r) => (r.limits.maxDeposit = '1'))).toThrow(/maximum/);
    expect(t((r) => (r.outputAmount = '90000000000000000'))).toThrow(/fee is above/);
    expect(t((r) => (r.outputAmount = '100000000000000001'))).toThrow(/out of range/);
    expect(t(() => undefined, NOW_ACROSS + 3 * 3600_000)).toThrow(/timestamp/);
    expect(t((r) => (r.fillDeadline = String(1797277571 + 30_000)))).toThrow(/fill deadline/);
    expect(t((r) => (r.spokePoolAddress = 'not-an-address'))).toThrow();
  });

  it('builds an exact approval for ERC-20 input and none for ETH', () => {
    const req: PartnerBridgeRequest = { ...ethReq, asset: 'USDG', amount: 10_000_000n };
    const raw = clone(fx('across-suggested-fees-weth-4663-1.json'));
    Object.assign(raw, { outputAmount: '9990000', inputToken: { address: USDG, symbol: 'USDG', decimals: 6, chainId: 4663 }, outputToken: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6, chainId: 1 }, limits: { minDeposit: '1000000', maxDeposit: '100000000000' } });
    const q = acrossQuoteFromResponse(req, raw, NOW_ACROSS);
    const ap = buildAcrossApproval(q)!;
    expect(ap.to.toLowerCase()).toBe(USDG.toLowerCase());
    const d = decodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), data: ap.data });
    expect(String(d.args[0]).toLowerCase()).toBe(ACROSS_SPOKE_POOLS[4663]!.address.toLowerCase());
    expect(d.args[1]).toBe(10_000_000n);
    expect(buildAcrossDeposit(q, NOW_ACROSS).value).toBe(0n);
  });

  it('maps token pairs only from the pinned table', () => {
    expect(bridgeTokenPair({ originChainId: 1, destinationChainId: 4663, asset: 'USDC' }).outputToken).toBe(USDG);
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 1, asset: 'USDC' })).toThrow();
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 250, asset: 'ETH' })).toThrow();
    // Added destinations: Polygon USDG → native USDC; BNB Chain takes ETH only; Avalanche takes USDC only.
    expect(bridgeTokenPair({ originChainId: 4663, destinationChainId: 137, asset: 'USDG' }).outputToken).toBe('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359');
    expect(bridgeTokenPair({ originChainId: 4663, destinationChainId: 56, asset: 'ETH' }).outputToken).toBe('0x2170Ed0880ac9A755fd29B2688956BD959F933F8');
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 56, asset: 'USDG' })).toThrow();
    expect(() => bridgeTokenPair({ originChainId: 4663, destinationChainId: 43114, asset: 'ETH' })).toThrow();
    expect(bridgeAssetsTo(56)).toEqual(['ETH', 'WETH']);
    expect(bridgeAssetsTo(43114)).toEqual(['USDG']);
    expect(bridgeAssetsTo(8453)).toEqual(['ETH', 'WETH', 'USDG']);
    expect(acrossFeesUrl(ethReq)).toMatch(/^https:\/\/app\.across\.to\/api\/suggested-fees\?inputToken=0x0Bd7/);
  });

  it('fetches with an injected fetch (no network) and reports provider errors', async () => {
    const ok: FetchLike = async () => ({ ok: true, status: 200, json: async () => fx('across-suggested-fees-weth-4663-1.json') });
    expect((await quoteAcross(ethReq, { fetchFn: ok, now: NOW_ACROSS })).outputAmount).toBe(99868733274651514n);
    const bad: FetchLike = async () => ({ ok: false, status: 400, json: async () => ({ message: 'Route not enabled' }) });
    await expect(quoteAcross(ethReq, { fetchFn: bad, now: NOW_ACROSS })).rejects.toThrow(/Route not enabled/);
  });

  it('parses fill status and the FundsDeposited event', () => {
    expect(acrossStatusFromResponse(fx('across-status-refunded.json'), 1)).toMatchObject({ status: 'refunded', depositId: '1', destinationChainId: 8453, refundTx: '0x' + '22'.repeat(32) });
    expect(acrossStatusFromResponse(fx('across-status-not-found.json'), 1).status).toBe('not_indexed');
    expect(acrossStatusFromResponse({ status: 'filled', fillTx: '0x' + '33'.repeat(32) }, 1)).toMatchObject({ status: 'filled', fillTx: '0x' + '33'.repeat(32) });
    const b = (a: string) => pad(a as `0x${string}`, { size: 32 });
    const topics = encodeEventTopics({ abi: ACROSS_SPOKE_POOL_ABI, eventName: 'FundsDeposited', args: { destinationChainId: 1n, depositId: 42n, depositor: b(DEAD) } });
    const data = encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes' }],
      [b(WETH_4663), b('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'), 5n, 4n, 1, 2, 3, b(OTHER), b(OTHER), '0x'],
    );
    const ev = parseAcrossDeposits(4663, [{ address: ACROSS_SPOKE_POOLS[4663]!.address, topics: topics as `0x${string}`[], data }, { address: OTHER, topics: topics as `0x${string}`[], data }]);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ depositId: 42n, destinationChainId: 1n, inputAmount: 5n, outputAmount: 4n });
    expect(ev[0]!.recipient.toLowerCase()).toBe(OTHER);
    expect(bytes32ToAddress(('0x' + 'ff'.repeat(32)) as `0x${string}`)).toBeNull();
  });
});

describe('Relay adapter', () => {
  const dep = RELAY_DEPLOYMENTS[4663]!;
  const usdgReq: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'USDG', amount: 10_000_000n, depositor: DEAD, recipient: DEAD };

  it('accepts the recorded ETH quote: pinned depository, order id bound, recipient checked', () => {
    const q = relayQuoteFromResponse(ethReq, fx('relay-quote-eth-4663-1.json'), NOW_RELAY);
    expect(q.deposit.to.toLowerCase()).toBe(dep.depository);
    expect(q.deposit.value).toBe(ethReq.amount);
    expect(q.approve).toBeUndefined();
    expect(q.expectedOutput).toBe(99876103355524016n);
    expect(q.minimumOutput).toBe(97878581288413536n);
    expect(q.totalFee).toBe(ethReq.amount - q.expectedOutput);
    expect(q.timeEstimateSec).toBe(4);
    const d = decodeRelayDepositCall(q.deposit.data)!;
    expect(d.fn).toBe('depositNative');
    expect(d.id).toBe(q.orderId);
    expect(relayQuoteBody(ethReq)).toMatchObject({ originCurrency: '0x0000000000000000000000000000000000000000', tradeType: 'EXACT_INPUT' });
  });

  it('Omega fast-bridge fee: appFees in the Relay request, fees.app bounded and shown as omegaFee', () => {
    const FEE_TO = '0x00000000000000000000000000000000000fee02' as const;
    expect(relayQuoteBody(ethReq)).not.toHaveProperty('appFees');
    expect(relayQuoteBody(ethReq, { recipient: FEE_TO, bps: 10 })).toMatchObject({ appFees: [{ recipient: getAddress(FEE_TO), fee: '10' }] });
    expect(relayQuoteBody(ethReq, { recipient: FEE_TO, bps: 0 })).not.toHaveProperty('appFees');
    expect(() => relayQuoteBody(ethReq, { recipient: FEE_TO, bps: 101 })).toThrow(/1%/);
    expect(() => relayQuoteBody(ethReq, { recipient: '0x0000000000000000000000000000000000000000', bps: 10 })).toThrow(/non-zero/);
    const withApp = (amount: string) => {
      const raw = clone(fx('relay-quote-eth-4663-1.json'));
      raw.fees.app = { currency: raw.fees.gas.currency, amount };
      return raw;
    };
    const tenBps = (ethReq.amount * 10n) / 10_000n;
    const q = relayQuoteFromResponse(ethReq, withApp(tenBps.toString()), NOW_RELAY, { recipient: FEE_TO, bps: 10 });
    expect(q.omegaFee).toBe(tenBps);
    expect(q.appFee).toEqual({ recipient: getAddress(FEE_TO), bps: 10 });
    expect(q.totalFee).toBe(ethReq.amount - q.expectedOutput);
    expect(() => relayQuoteFromResponse(ethReq, withApp((tenBps * 2n).toString()), NOW_RELAY, { recipient: FEE_TO, bps: 10 })).toThrow(/above the Omega/);
    expect(() => relayQuoteFromResponse(ethReq, withApp(tenBps.toString()), NOW_RELAY)).toThrow(/did not ask/);
    expect(relayQuoteFromResponse(ethReq, fx('relay-quote-eth-4663-1.json'), NOW_RELAY).omegaFee).toBe(0n);
  });

  it('accepts the recorded USDG quote with an exact approval to the depository', () => {
    const q = relayQuoteFromResponse(usdgReq, fx('relay-quote-usdg-4663-1.json'), NOW_RELAY);
    expect(q.approve!.to.toLowerCase()).toBe(USDG.toLowerCase());
    const d = decodeRelayDepositCall(q.deposit.data)!;
    expect(d).toMatchObject({ fn: 'depositErc20', amount: 10_000_000n });
    expect(d.token!.toLowerCase()).toBe(USDG.toLowerCase());
  });

  it('refuses and names a deposit or approval target that is not pinned', () => {
    const raw = clone(fx('relay-quote-eth-4663-1.json'));
    raw.steps[0].items[0].data.to = '0x00000000000000000000000000000000000000c1';
    expect(() => relayQuoteFromResponse(ethReq, raw, NOW_RELAY)).toThrow(RelayTargetMismatchError);
    const raw2 = clone(fx('relay-quote-usdg-4663-1.json'));
    raw2.steps[0].items[0].data.data = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), args: ['0x00000000000000000000000000000000000000c2', 10_000_000n] });
    expect(() => relayQuoteFromResponse(usdgReq, raw2, NOW_RELAY)).toThrow(RelayTargetMismatchError);
    const raw3 = clone(fx('relay-quote-usdg-4663-1.json'));
    raw3.steps[0].items[0].data.data = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), args: [dep.depository, (1n << 256n) - 1n] });
    expect(() => relayQuoteFromResponse(usdgReq, raw3, NOW_RELAY)).toThrow(/exactly/);
    const raw4 = clone(fx('relay-quote-eth-4663-1.json'));
    raw4.protocol.v2.paymentDetails.depository = '0x00000000000000000000000000000000000000c3';
    expect(() => relayQuoteFromResponse(ethReq, raw4, NOW_RELAY)).toThrow(RelayTargetMismatchError);
  });

  it('refuses orders that do not match the request', () => {
    const t = (patch: (r: any) => void, req = ethReq) => {
      const raw = clone(fx('relay-quote-eth-4663-1.json'));
      patch(raw);
      return () => relayQuoteFromResponse(req, raw, NOW_RELAY);
    };
    expect(t((r) => (r.protocol.v2.orderData.output.payments[0].recipient = OTHER))).toThrow(/recipient/);
    expect(t((r) => (r.details.recipient = OTHER))).toThrow(/recipient/);
    expect(t((r) => (r.protocol.v2.orderData.output.chainId = 'base'))).toThrow(/destination/);
    expect(t((r) => (r.details.currencyOut.currency.address = USDG))).toThrow(/token/);
    expect(t((r) => (r.protocol.v2.orderId = '0x' + '00'.repeat(32)))).toThrow(/order/);
    expect(t((r) => (r.steps[0].items[0].data.value = '1'))).toThrow(/amount/);
    expect(t((r) => (r.steps[0].items[0].data.chainId = 1))).toThrow(/chain 1/);
    expect(t((r) => r.steps.push({ id: 'swap', kind: 'transaction', items: r.steps[0].items }))).toThrow(/unexpected step/);
    expect(t((r) => (r.steps[0].kind = 'signature'))).toThrow(/signature/);
    expect(t((r) => delete r.protocol)).toThrow(/order data/);
    expect(t((r) => (r.protocol.v2.orderData.inputs[0].refunds[0].recipient = OTHER))).toThrow(/refunds/);
    expect(t((r) => ((r.details.currencyOut.amount = '80000000000000000'), (r.protocol.v2.orderData.output.payments[0].minimumAmount = '79000000000000000')))).toThrow(/fee is above/);
    expect(t((r) => (r.protocol.v2.orderData.output.payments[0].minimumAmount = '99976103355524016'))).toThrow(/out of range/);
    expect(t(() => undefined, { ...ethReq, recipient: OTHER })).toThrow(/recipient/);
  });

  it('parses request status', () => {
    expect(relayStatusFromResponse(fx('relay-status-waiting.json'), 1).status).toBe('waiting');
    expect(relayStatusFromResponse({ status: 'success', txHashes: ['0x' + '44'.repeat(32), 'bad'] }, 1)).toMatchObject({ status: 'success', destinationTxHashes: ['0x' + '44'.repeat(32)] });
    expect(relayStatusFromResponse({ status: 'weird' }, 1).status).toBe('unknown');
  });
});

describe('swap quote comparison (quotes only)', () => {
  const req: AltQuoteRequest = { chainId: 4663, tokenIn: { address: 'native', decimals: 18 }, tokenOut: { address: USDG.toLowerCase() as `0x${string}`, decimals: 6 }, amountIn: 1000000000000000n };

  it('KyberSwap: accepts the pinned router, refuses another', () => {
    const q = kyberQuoteFromResponse(req, fx('kyberswap-route-eth-usdg.json'), 1);
    expect(q).toMatchObject({ status: 'ok', amountOut: 1446138n, router: AGGREGATOR_ROUTERS[4663]!.kyberswap, executable: false });
    const raw = clone(fx('kyberswap-route-eth-usdg.json'));
    raw.data.routerAddress = OTHER;
    expect(kyberQuoteFromResponse(req, raw, 1).status).toBe('refused');
    expect(kyberQuoteFromResponse({ ...req, amountIn: 5n }, fx('kyberswap-route-eth-usdg.json'), 1).status).toBe('refused');
    expect(kyberQuoteFromResponse(req, { code: 4008, message: 'route not found' }, 1)).toMatchObject({ status: 'unavailable' });
  });

  it('ParaSwap: accepts AugustusV6.2 as router and spender, refuses anything else', () => {
    const q = paraswapQuoteFromResponse(req, fx('paraswap-price-eth-usdg.json'), 1);
    expect(q).toMatchObject({ status: 'ok', amountOut: 1445307n, executable: false });
    const raw = clone(fx('paraswap-price-eth-usdg.json'));
    raw.priceRoute.tokenTransferProxy = OTHER;
    expect(paraswapQuoteFromResponse(req, raw, 1).status).toBe('refused');
    const raw2 = clone(fx('paraswap-price-eth-usdg.json'));
    raw2.priceRoute.network = 1;
    expect(paraswapQuoteFromResponse(req, raw2, 1).status).toBe('refused');
    expect(paraswapQuoteFromResponse(req, { error: 'No routes found with enough liquidity' }, 1).status).toBe('unavailable');
  });

  it('network errors become "unavailable", never a throw', async () => {
    const boom: FetchLike = async () => {
      throw new Error('blocked by CSP');
    };
    expect(await quoteKyberSwap(req, { fetchFn: boom, now: 1 })).toMatchObject({ status: 'unavailable', reason: 'blocked by CSP' });
  });

  it('Uniswap v4: best hookless pool over native and WETH variants (eth_call only)', async () => {
    const calls: string[] = [];
    const client = {
      getBlockNumber: async () => 7n,
      call: async ({ data, to }: { data: `0x${string}`; to: string }) => {
        calls.push(to);
        const { args } = decodeFunctionData({ abi: V4_QUOTER_ABI, data });
        const k = (args as any)[0].poolKey;
        if (k.currency0 === '0x0000000000000000000000000000000000000000' && k.fee === 500) return { data: encodeFunctionResult({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', result: [1444513n, 42685n] }) };
        if (k.fee === 3000) return { data: encodeFunctionResult({ abi: V4_QUOTER_ABI, functionName: 'quoteExactInputSingle', result: [1437437n, 42685n] }) };
        throw new Error('execution reverted');
      },
    } as unknown as PublicClient;
    const q = await quoteUniswapV4(wrapReadClient(4663, client, 'fake'), req);
    expect(q).toMatchObject({ status: 'ok', amountOut: 1444513n, route: 'v4 ETH pool, fee 0.05%' });
    expect(calls).toHaveLength(8);
    expect(new Set(calls)).toEqual(new Set(['0x8dc178efb8111bb0973dd9d722ebeff267c98f94']));
  });

  it('ranks rows, marks only Uniswap v3 executable, and states the difference', () => {
    const k = kyberQuoteFromResponse(req, fx('kyberswap-route-eth-usdg.json'), 1);
    const p = paraswapQuoteFromResponse(req, fx('paraswap-price-eth-usdg.json'), 1);
    const c = compareSwapQuotes(1445000n, 'v3 0.01%', [k, p, { provider: 'uniswap-v4', status: 'unavailable', reason: 'none', observedAt: 1, executable: false }]);
    expect(c.best.provider).toBe('kyberswap');
    expect(c.v3IsBest).toBe(false);
    expect(c.rows.map((r) => r.provider)).toEqual(['kyberswap', 'paraswap', 'uniswap-v3', 'uniswap-v4']);
    expect(c.rows.filter((r) => r.executable).map((r) => r.provider)).toEqual(['uniswap-v3']);
    expect(c.rows[0]!.diffBps).toBe(diffBps(1445000n, 1446138n));
    expect(diffBps(10_000n, 9_990n)).toBe(-10);
  });
});
