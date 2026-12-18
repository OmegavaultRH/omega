/**
 * Any-token bridging through Relay (swap on Robinhood Chain, then deposit), against real Relay answers recorded on
 * 2026-12-17 (fixtures/partner/relay-quote-lock-*.json, relay-quote-eth-usdt-*.json): 1,000,000 $LOCK → ETH / USDC on
 * Ethereum, and 0.02 ETH → USDT on Ethereum. The deposit for the $LOCK quotes goes through Relay's approval proxy.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, getAddress, type Hex } from 'viem';
import { bridgeTokenPair, quoteAcross, type PartnerBridgeRequest } from './across.ts';
import { checkRelayProxyDeposit, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS, RELAY_DEPLOYMENTS, RELAY_PROXY_ABI, RELAY_ROUTER_CLEANUP_ABI, RelayTargetMismatchError, relayMinDeposit, relayQuoteBody, relayQuoteFromResponse, rewriteRelayProxyMinDeposit } from './relay.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/partner/${n}`, import.meta.url), 'utf8'));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const NOW = 1_797_480_000_000;
const ME = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f' as const;
const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94' as const;
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' as const;
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7' as const;
const dep = RELAY_DEPLOYMENTS[4663]!;

const lockTo = (output: { address: `0x${string}` | 'native'; symbol: string; decimals: number }): PartnerBridgeRequest => ({
  originChainId: 4663,
  destinationChainId: 1,
  asset: 'ETH',
  amount: 1_000_000n * 10n ** 18n,
  depositor: ME,
  recipient: ME,
  tokens: { input: { address: LOCK, symbol: 'LOCK', decimals: 18 }, output },
});
const lockEth = lockTo({ address: 'native', symbol: 'ETH', decimals: 18 });
const lockUsdc = lockTo({ address: USDC, symbol: 'USDC', decimals: 6 });
const ethUsdt: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 2n * 10n ** 16n, depositor: ME, recipient: ME, tokens: { input: { address: 'native', symbol: 'ETH', decimals: 18 }, output: { address: USDT, symbol: 'USDT', decimals: 6 } } };

/** Re-encode the proxy call of a fixture after changing its decoded arguments. */
function editProxy(raw: ReturnType<typeof fx>, edit: (a: unknown[]) => void) {
  const step = raw.steps.find((s: { id: string }) => s.id === 'deposit');
  const args = [...decodeFunctionData({ abi: RELAY_PROXY_ABI, data: step.items[0].data.data as Hex }).args] as unknown[];
  edit(args);
  step.items[0].data.data = encodeFunctionData({ abi: RELAY_PROXY_ABI, functionName: 'transferAndMulticall', args: args as never });
  return raw;
}

describe('any-token pair', () => {
  it('maps picked tokens (native = zero address) and keeps the pinned assets unchanged', () => {
    expect(bridgeTokenPair(lockEth)).toMatchObject({ inputToken: LOCK, outputToken: '0x0000000000000000000000000000000000000000', native: false, outputNative: true, custom: true, inputDecimals: 18, outputDecimals: 18 });
    expect(bridgeTokenPair({ originChainId: 4663, destinationChainId: 1, asset: 'ETH' })).toMatchObject({ native: true, outputNative: true, custom: false });
    expect(relayQuoteBody(lockUsdc)).toMatchObject({ originCurrency: getAddress(LOCK), destinationCurrency: getAddress(USDC) });
    expect(relayQuoteBody(ethUsdt)).toMatchObject({ originCurrency: '0x0000000000000000000000000000000000000000', destinationCurrency: getAddress(USDT) });
  });
  it('Across is not offered for other tokens', async () => {
    await expect(quoteAcross(lockEth, { fetchFn: () => Promise.reject(new Error('no network')) })).rejects.toThrow(/Across moves only/);
  });
});

describe('Relay any-token quotes (recorded)', () => {
  it('$LOCK → ETH: swap through the pinned proxy, deposit of ETH for your order; approval to the proxy', () => {
    const q = relayQuoteFromResponse(lockEth, fx('relay-quote-lock-eth-4663-1.json'), NOW);
    expect(q.deposit.to.toLowerCase()).toBe(dep.approvalProxy);
    expect(q.spender.toLowerCase()).toBe(dep.approvalProxy);
    expect(q.proxy).toMatchObject({ deposits: 'native', amount: lockEth.amount });
    expect(q.proxy!.token.toLowerCase()).toBe(LOCK);
    expect(q.proxy!.swapTargets.length).toBeGreaterThan(0);
    expect(q.expectedOutput).toBe(66880659740170003n);
    expect(q.valueLossBps).toBeGreaterThanOrEqual(0);
    expect(q.valueLossBps).toBeLessThan(1000);
    expect(q.totalFee).toBe(0n);
    expect(q.outputDecimals).toBe(18);
  });
  it('$LOCK → USDC: swap to USDG, deposit of USDG (the token the order expects)', () => {
    const q = relayQuoteFromResponse(lockUsdc, fx('relay-quote-lock-usdc-4663-1.json'), NOW);
    expect(q.proxy!.deposits).toBe(getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168'));
    expect(q.outputCurrency).toBe(USDC);
    expect(q.outputDecimals).toBe(6);
  });
  it('ETH → USDT: plain depository deposit, no proxy', () => {
    const q = relayQuoteFromResponse(ethUsdt, fx('relay-quote-eth-usdt-4663-1.json'), NOW);
    expect(q.deposit.to.toLowerCase()).toBe(dep.depository);
    expect(q.proxy).toBeUndefined();
    expect(q.expectedOutput).toBe(27684228n);
  });
});

describe('Relay any-token: refusals', () => {
  const raw = () => clone(fx('relay-quote-lock-eth-4663-1.json'));
  it('refuses a proxy deposit for the pinned assets (only any-token quotes may swap)', () => {
    expect(() => relayQuoteFromResponse({ ...lockEth, tokens: undefined, asset: 'USDG', amount: lockEth.amount }, raw(), NOW)).toThrow();
  });
  it('refuses when the proxy would take more, or another token', () => {
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[1] as bigint[])[0] = lockEth.amount + 1n)), NOW)).toThrow(/exactly your amount/);
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[0] as string[])[0] = USDC)), NOW)).toThrow(/token you chose/);
  });
  it('refuses a step that may fail silently, or that sends ETH', () => {
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[2] as { allowFailure: boolean }[])[1]!.allowFailure = true)), NOW)).toThrow(/must succeed/);
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[2] as { value: bigint }[])[1]!.value = 1n)), NOW)).toThrow(/sends eth/i);
  });
  it('refuses a final deposit for someone else, another order, or outside the depository', () => {
    const lastWith = (mut: (cleanup: readonly unknown[]) => unknown[]) =>
      editProxy(raw(), (a) => {
        const calls = a[2] as { target: string; callData: Hex }[];
        const last = calls[calls.length - 1]!;
        const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: last.callData });
        last.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupNativeViaCall', args: mut(f.args) as never });
      });
    const otherDepositor = encodeFunctionData({ abi: [{ type: 'function', name: 'depositNative', stateMutability: 'payable', inputs: [{ type: 'address' }, { type: 'bytes32' }], outputs: [] }] as const, args: ['0x00000000000000000000000000000000000000c1', ('0x' + '11'.repeat(32)) as Hex] });
    expect(() => relayQuoteFromResponse(lockEth, lastWith((x) => [x[0], '0x00000000000000000000000000000000000000c2', x[2]]), NOW)).toThrow(/depository/);
    expect(() => relayQuoteFromResponse(lockEth, lastWith((x) => [x[0], x[1], otherDepositor]), NOW)).toThrow(/credits you|order id/);
  });
  it('refuses a final step that is not the pinned router, and extra calls into Relay contracts', () => {
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[2] as { target: string }[]).at(-1)!.target = '0x00000000000000000000000000000000000000c3')), NOW)).toThrow(/router/);
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => (a[2] as unknown[]).splice(2, 0, { target: dep.depository, allowFailure: false, value: 0n, callData: '0x49290c1c' })), NOW)).toThrow(/relay contracts/i);
  });
  it('refuses an approval inside the swap for more than your amount', () => {
    const big = encodeFunctionData({ abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const, args: ['0x603206D6105217DD972E4Ab30676A220CA393346', 2n ** 255n] });
    expect(() => relayQuoteFromResponse(lockEth, editProxy(raw(), (a) => ((a[2] as { callData: Hex }[])[0]!.callData = big)), NOW)).toThrow(/at most your amount/);
  });
  it('refuses a wallet approval to anything but the proxy on a swap quote', () => {
    const r = raw();
    const step = r.steps.find((s: { id: string }) => s.id === 'approve');
    step.items[0].data.data = encodeFunctionData({ abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const, args: [getAddress(dep.depository), lockEth.amount] });
    expect(() => relayQuoteFromResponse(lockEth, r, NOW)).toThrow(RelayTargetMismatchError);
  });
  it('refuses a trade without dollar values, or one that loses more than 10 %', () => {
    const noUsd = raw();
    delete noUsd.details.currencyIn.amountUsd;
    expect(() => relayQuoteFromResponse(lockEth, noUsd, NOW)).toThrow(/dollar value/);
    const lossy = raw();
    lossy.details.currencyOut.amountUsd = String(Number(lossy.details.currencyIn.amountUsd) * 0.8);
    expect(() => relayQuoteFromResponse(lockEth, lossy, NOW)).toThrow(/lose 20\.0%/);
  });
  it('the shared checker passes the recorded call and names each check', () => {
    const q = relayQuoteFromResponse(lockEth, fx('relay-quote-lock-eth-4663-1.json'), NOW);
    const v = checkRelayProxyDeposit({ chainId: 4663, to: q.deposit.to, data: q.deposit.data, value: q.deposit.value }, { chainId: 4663, depositor: ME, inputToken: LOCK, amount: lockEth.amount, orderId: q.orderId, minDeposit: q.orderDeposit!.minDeposit });
    expect(v.ok).toBe(true);
    expect(v.checks.length).toBeGreaterThanOrEqual(10);
  });
});

// ------------------------------------------------------------------------------------------------ on-chain minimum
const ATTACKER = '0x00000000000000000000000000000000000000e7' as const;
const DEX = '0x603206D6105217DD972E4Ab30676A220CA393346' as const;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const ERC20_EXTRA_ABI = [
  { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'transferFrom', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'increaseAllowance', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'permit', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'permit', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }], outputs: [] },
] as const;
const R32 = ('0x' + '11'.repeat(32)) as Hex;
const ATTACK_CALLS: Record<string, { target: `0x${string}`; callData: Hex }> = {
  'transfer of your token to an attacker': { target: LOCK, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'transfer', args: [ATTACKER, lockEth.amount] }) },
  'transfer of the swap result': { target: USDG, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'transfer', args: [ATTACKER, 1n] }) },
  transferFrom: { target: LOCK, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'transferFrom', args: [ME, ATTACKER, lockEth.amount] }) },
  increaseAllowance: { target: LOCK, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'increaseAllowance', args: [ATTACKER, lockEth.amount] }) },
  permit: { target: LOCK, callData: encodeFunctionData({ abi: [ERC20_EXTRA_ABI[4]], functionName: 'permit', args: [ME, ATTACKER, lockEth.amount, 2n ** 40n, 27, R32, R32] }) },
  'DAI-style permit': { target: LOCK, callData: encodeFunctionData({ abi: [ERC20_EXTRA_ABI[5]], functionName: 'permit', args: [ME, ATTACKER, 0n, 2n ** 40n, true, 27, R32, R32] }) },
  'approve to an address the swap never calls': { target: LOCK, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'approve', args: [ATTACKER, lockEth.amount] }) },
};
/** Insert a call just before the router's final call. */
const insertBeforeLast = (raw: ReturnType<typeof fx>, c: { target: `0x${string}`; callData: Hex }) =>
  editProxy(raw, (a) => {
    const calls = a[2] as unknown[];
    calls.splice(calls.length - 1, 0, { target: c.target, allowFailure: false, value: 0n, callData: c.callData });
  });
const lastMin = (data: Hex): bigint[] => {
  const calls = decodeFunctionData({ abi: RELAY_PROXY_ABI, data }).args[2];
  const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: calls[calls.length - 1]!.callData });
  return f.functionName === 'cleanupNativeViaCall' ? [f.args[0]] : [...f.args[3]];
};
const proxyData = (raw: ReturnType<typeof fx>) => raw.steps.find((s: { id: string }) => s.id === 'deposit').items[0].data.data as Hex;

describe('Relay any-token: the deposit transaction itself requires the order amount', () => {
  it('Relay answers carry a minimum of 0 in the router call (the reason for the rewrite)', () => {
    expect(lastMin(proxyData(fx('relay-quote-lock-eth-4663-1.json')))).toEqual([0n]);
    expect(lastMin(proxyData(fx('relay-quote-lock-usdc-4663-1.json')))).toEqual([0n]);
  });
  it.each([
    ['relay-quote-lock-eth-4663-1.json', lockEth, 67070760358373643n, 65729345151206170n],
    ['relay-quote-lock-usdc-4663-1.json', lockUsdc, 93112214n, 91249969n],
  ] as const)('%s: the wallet gets the rewritten call, its minimum = paymentDetails.amount − 2 %% slippage', (file, req, expected, min) => {
    const raw = fx(file);
    const q = relayQuoteFromResponse(req, raw, NOW);
    expect(q.orderDeposit).toMatchObject({ amount: expected, minDeposit: min, toleranceBps: 200 });
    // Same as Relay's own minimum for the swap result (details.refundCurrency.minimumAmount).
    expect(String(min)).toBe(raw.details.refundCurrency.minimumAmount);
    expect(q.deposit.data).not.toBe(proxyData(raw));
    expect(lastMin(q.deposit.data)).toEqual([min]);
    expect(q.proxy!.minDeposit).toBe(min);
    // Everything else in the call is Relay's, unchanged.
    expect(q.deposit.data).toBe(rewriteRelayProxyMinDeposit(proxyData(raw), min));
    const orig = decodeFunctionData({ abi: RELAY_PROXY_ABI, data: proxyData(raw) }).args;
    const now = decodeFunctionData({ abi: RELAY_PROXY_ABI, data: q.deposit.data }).args;
    expect(now[0]).toEqual(orig[0]);
    expect(now[1]).toEqual(orig[1]);
    expect(now[2].slice(0, -1)).toEqual(orig[2].slice(0, -1));
    expect([now[3], now[4], now[5]]).toEqual([orig[3], orig[4], orig[5]]);
  });
  it('the slippage taken from the quote is capped; a missing one uses the default', () => {
    const wide = clone(fx('relay-quote-lock-usdc-4663-1.json'));
    wide.details.slippageTolerance = { origin: { percent: '50.00' } };
    const q = relayQuoteFromResponse(lockUsdc, wide, NOW);
    expect(q.orderDeposit!.toleranceBps).toBe(RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS);
    expect(lastMin(q.deposit.data)).toEqual([relayMinDeposit(93112214n, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS)]);
    const none = clone(fx('relay-quote-lock-usdc-4663-1.json'));
    delete none.details.slippageTolerance;
    expect(relayQuoteFromResponse(lockUsdc, none, NOW).orderDeposit!.toleranceBps).toBe(200);
    expect(relayMinDeposit(1000n, 10_000)).toBe(970n);
  });
  it('refuses an any-token quote whose order names no expected deposit (or 0)', () => {
    const r = clone(fx('relay-quote-lock-eth-4663-1.json'));
    delete r.protocol.v2.paymentDetails;
    expect(() => relayQuoteFromResponse(lockEth, r, NOW)).toThrow(/no expected deposit/);
    const z = clone(fx('relay-quote-lock-eth-4663-1.json'));
    z.protocol.v2.paymentDetails.amount = '0';
    expect(() => relayQuoteFromResponse(lockEth, z, NOW)).toThrow(/no expected deposit/);
  });
  it.each(Object.entries(ATTACK_CALLS))('refuses a swap list with an inserted %s', (_n, c) => {
    expect(() => relayQuoteFromResponse(lockEth, insertBeforeLast(clone(fx('relay-quote-lock-eth-4663-1.json')), c), NOW)).toThrow(/swap-and-deposit refused/);
  });
  it('refuses an approval inside the swap to a contract the swap calls only before, or to the Relay router', () => {
    // Move the approval after the DEX call: the spender is then not a later call target.
    const moved = editProxy(clone(fx('relay-quote-lock-eth-4663-1.json')), (a) => {
      const calls = a[2] as unknown[];
      const [approve] = calls.splice(0, 1);
      calls.splice(1, 0, approve);
    });
    expect(() => relayQuoteFromResponse(lockEth, moved, NOW)).toThrow(/approvals inside the swap/);
    const toRouter = editProxy(clone(fx('relay-quote-lock-eth-4663-1.json')), (a) => {
      (a[2] as { callData: Hex }[])[0]!.callData = encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'approve', args: [getAddress(dep.erc20Router), lockEth.amount] });
    });
    expect(() => relayQuoteFromResponse(lockEth, toRouter, NOW)).toThrow(/approvals inside the swap/);
    // An approval on another token (e.g. the swap result) is refused too.
    expect(() => relayQuoteFromResponse(lockEth, insertBeforeLast(clone(fx('relay-quote-lock-eth-4663-1.json')), { target: USDG, callData: encodeFunctionData({ abi: ERC20_EXTRA_ABI, functionName: 'approve', args: [DEX, 1n] }) }), NOW)).toThrow(/swap-and-deposit refused/);
  });
  it('refuses another order id or another depository in the final call', () => {
    const otherOrder = clone(fx('relay-quote-lock-eth-4663-1.json'));
    otherOrder.protocol.v2.orderId = '0x' + '22'.repeat(32);
    expect(() => relayQuoteFromResponse(lockEth, otherOrder, NOW)).toThrow(/order id/);
    const otherDep = editProxy(clone(fx('relay-quote-lock-usdc-4663-1.json')), (a) => {
      const calls = a[2] as { callData: Hex }[];
      const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: calls.at(-1)!.callData });
      if (f.functionName !== 'cleanupErc20sViaCall') throw new Error('fixture');
      calls.at(-1)!.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupErc20sViaCall', args: [f.args[0], [ATTACKER], f.args[2], f.args[3]] });
    });
    expect(() => relayQuoteFromResponse(lockUsdc, otherDep, NOW)).toThrow(/depository/);
  });
  it('the shared checker refuses a minimum of 0, a minimum below the bound, and a check without a bound', () => {
    const q = relayQuoteFromResponse(lockUsdc, fx('relay-quote-lock-usdc-4663-1.json'), NOW);
    const base = { chainId: 4663, depositor: ME, inputToken: LOCK, amount: lockUsdc.amount, orderId: q.orderId, depositCurrency: USDG };
    const tx = (data: Hex) => ({ chainId: 4663, to: q.deposit.to, data, value: 0n });
    const min = q.orderDeposit!.minDeposit;
    const fail = (v: ReturnType<typeof checkRelayProxyDeposit>) => v.checks.filter((c) => !c.ok).map((c) => c.label);
    expect(checkRelayProxyDeposit(tx(q.deposit.data), { ...base, minDeposit: min }).ok).toBe(true);
    expect(fail(checkRelayProxyDeposit(tx(proxyData(fx('relay-quote-lock-usdc-4663-1.json'))), { ...base, minDeposit: min }))).toEqual([expect.stringMatching(/reverts unless/)]);
    expect(fail(checkRelayProxyDeposit(tx(rewriteRelayProxyMinDeposit(q.deposit.data, min - 1n)), { ...base, minDeposit: min }))).toEqual([expect.stringMatching(/reverts unless/)]);
    expect(checkRelayProxyDeposit(tx(q.deposit.data), { ...base, minDeposit: 0n }).ok).toBe(false);
    expect(() => rewriteRelayProxyMinDeposit(q.deposit.data, 0n)).toThrow();
  });
});
