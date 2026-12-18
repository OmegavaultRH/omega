import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionData, pad, parseAbi, type Hex } from 'viem';
import { ACROSS_SPOKE_POOLS, ACROSS_SPOKE_POOL_ABI, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS, RELAY_DEPLOYMENTS, RELAY_DEPOSITORY_ABI, RELAY_PROXY_ABI, RELAY_ROUTER_CLEANUP_ABI, relayMinDeposit, relayQuoteFromResponse, rewriteRelayProxyMinDeposit, type PartnerBridgeRequest } from '@omega/chain';
import { decodeCalldata } from './decode.ts';
import { analyzeTransaction } from './analyze.ts';
import { decodeAcrossDepositCall, verifyPartnerApproval, verifyPartnerDeposit, type PartnerDepositExpectation } from './partnerBridge.ts';

const USER = '0x00000000000000000000000000000000000000a1' as const;
const ATTACKER = '0x00000000000000000000000000000000000000e7' as const;
const POOL = ACROSS_SPOKE_POOLS[4663]!;
const WETH = POOL.wrappedNative;
const WETH_L1 = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as const;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as const;
const DEP = RELAY_DEPLOYMENTS[4663]!.depository;
const NOW = 1_800_000_000;
const ORDER = ('0x' + '5a'.repeat(32)) as Hex;

function acrossData(o: Partial<{ recipient: `0x${string}`; outputToken: `0x${string}`; dest: bigint; out: bigint; depositor: `0x${string}`; message: Hex; amount: bigint }> = {}): Hex {
  return encodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, functionName: 'depositV3', args: [o.depositor ?? USER, o.recipient ?? USER, WETH, o.outputToken ?? WETH_L1, o.amount ?? 1000n, o.out ?? 990n, o.dest ?? 1n, '0x0000000000000000000000000000000000000000', NOW - 10, NOW + 3600, 0, o.message ?? '0x'] });
}
const acrossExp: PartnerDepositExpectation = { provider: 'across', chainId: 4663, from: USER, recipient: USER, destinationChainId: 1, inputToken: 'native', outputToken: WETH_L1, amount: 1000n, minOutput: 990n, nowSec: NOW };

describe('Across deposit verification', () => {
  it('passes every check for the deposit Omega builds', () => {
    const v = verifyPartnerDeposit({ chainId: 4663, to: POOL.address, data: acrossData(), value: 1000n }, acrossExp);
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it.each([
    ['recipient', { recipient: ATTACKER }, /Recipient/],
    ['destination chain', { dest: 8453n }, /Destination chain/],
    ['output token', { outputToken: USDG }, /Output token/],
    ['depositor', { depositor: ATTACKER }, /Refunds go to you/],
    ['output amount', { out: 1n }, /at least the quoted/],
    ['message', { message: '0x1234' as Hex }, /No message/],
    ['amount', { amount: 999n }, /exactly the amount/],
  ] as const)('fails when the %s differs', (_n, patch, label) => {
    const v = verifyPartnerDeposit({ chainId: 4663, to: POOL.address, data: acrossData(patch), value: 1000n }, acrossExp);
    expect(v.ok).toBe(false);
    expect(v.checks.find((c) => !c.ok)!.label).toMatch(label);
  });

  it('fails for another target, wrong ETH value or wrong chain', () => {
    expect(verifyPartnerDeposit({ chainId: 4663, to: ATTACKER, data: acrossData(), value: 1000n }, acrossExp).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 4663, to: POOL.address, data: acrossData(), value: 0n }, acrossExp).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 1, to: POOL.address, data: acrossData(), value: 1000n }, acrossExp).ok).toBe(false);
  });

  it('decodes the bytes32 deposit() form and flags a non-EVM recipient', () => {
    const b = (a: string) => pad(a as Hex, { size: 32 });
    const data = encodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, functionName: 'deposit', args: [b(USER), ('0x' + 'ff'.repeat(32)) as Hex, b(WETH), b(WETH_L1), 1000n, 990n, 1n, b('0x0000000000000000000000000000000000000000'), NOW, NOW + 60, 0, '0x'] });
    const d = decodeAcrossDepositCall(data)!;
    expect(d.fn).toBe('deposit');
    expect(d.recipient).toBeNull();
    const r = analyzeTransaction({ from: USER, to: POOL.address, data, value: 1000n }, { chainId: 4663, now: NOW * 1000 });
    expect(r.findings.some((f) => f.title === 'Bridge recipient is not an EVM address')).toBe(true);
  });

  it('the analyzer decodes the deposit at the pinned SpokePool only, and flags a recipient that is not the intent', () => {
    const n = decodeCalldata(POOL.address, acrossData({ recipient: ATTACKER }), 1000n);
    expect(n).toMatchObject({ kind: 'bridge', functionName: 'depositV3', recipient: ATTACKER, destinationChainId: 1n, amount: 1000n, amountMin: 990n });
    expect(decodeCalldata(ATTACKER, acrossData(), 1000n).kind).toBe('unknown');
    const r = analyzeTransaction({ from: USER, to: POOL.address, data: acrossData({ recipient: ATTACKER }), value: 1000n }, { chainId: 4663, now: NOW * 1000, intent: { kind: 'other', recipient: USER, amount: 1000n } });
    expect(r.findings.some((f) => f.category === 'unexpected_recipient' && f.severity === 'high')).toBe(true);
  });
});

describe('Relay deposit verification', () => {
  const relayExp: PartnerDepositExpectation = { provider: 'relay', chainId: 4663, from: USER, recipient: USER, destinationChainId: 1, inputToken: 'native', outputToken: '0x0000000000000000000000000000000000000000', amount: 1000n, minOutput: 900n, relayOrder: { orderId: ORDER, recipient: USER, destinationChainId: 1, outputCurrency: '0x0000000000000000000000000000000000000000', minimumAmount: 950n }, nowSec: NOW };
  const native = (id: Hex = ORDER, who: `0x${string}` = USER) => encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositNative', args: [who, id] });

  it('passes for a depositNative to the pinned depository bound to the order', () => {
    const v = verifyPartnerDeposit({ chainId: 4663, to: DEP, data: native(), value: 1000n }, relayExp);
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.checks.some((c) => /attested by Relay/.test(c.label))).toBe(true);
  });

  it('fails for another order id, depositor, target, or an order paying someone else', () => {
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data: native(('0x' + '00'.repeat(32)) as Hex), value: 1000n }, relayExp).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data: native(ORDER, ATTACKER), value: 1000n }, relayExp).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 4663, to: ATTACKER, data: native(), value: 1000n }, relayExp).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data: native(), value: 1000n }, { ...relayExp, relayOrder: { ...relayExp.relayOrder!, recipient: ATTACKER } }).ok).toBe(false);
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data: native(), value: 1000n }, { ...relayExp, relayOrder: undefined }).ok).toBe(false);
  });

  it('checks ERC-20 deposits and exact approvals to the pinned spender', () => {
    const data = encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositErc20', args: [USER, USDG, 1000n, ORDER] });
    const exp = { ...relayExp, inputToken: USDG.toLowerCase() as `0x${string}` };
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data, value: 0n }, exp).ok).toBe(true);
    expect(verifyPartnerDeposit({ chainId: 4663, to: DEP, data, value: 1n }, exp).ok).toBe(false);
    const approve = (sp: `0x${string}`, amt: bigint) => encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), args: [sp, amt] });
    expect(verifyPartnerApproval({ chainId: 4663, to: USDG, data: approve(DEP, 1000n), value: 0n }, { provider: 'relay', chainId: 4663, token: USDG, amount: 1000n }).ok).toBe(true);
    expect(verifyPartnerApproval({ chainId: 4663, to: USDG, data: approve(ATTACKER, 1000n), value: 0n }, { provider: 'relay', chainId: 4663, token: USDG, amount: 1000n }).ok).toBe(false);
    expect(verifyPartnerApproval({ chainId: 4663, to: USDG, data: approve(POOL.address, (1n << 256n) - 1n), value: 0n }, { provider: 'across', chainId: 4663, token: USDG, amount: 1000n }).ok).toBe(false);
  });

  it('the analyzer says the recipient is set by the order', () => {
    const r = analyzeTransaction({ from: USER, to: DEP, data: native(), value: 1000n }, { chainId: 4663, now: NOW * 1000 });
    expect(r.decoded?.kind).toBe('bridge');
    expect(r.findings.some((f) => f.title === 'Recipient is set by the bridge order, not by this transaction')).toBe(true);
  });
});

describe('Relay any-token (swap through the pinned approval proxy)', () => {
  // Real Relay answer, 2026-12-17: 1,000,000 $LOCK on Robinhood Chain → ETH on Ethereum.
  const raw = JSON.parse(readFileSync(new URL('../../chain/src/fixtures/partner/relay-quote-lock-eth-4663-1.json', import.meta.url), 'utf8'));
  const ME = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f' as const;
  const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94' as const;
  const step = raw.steps.find((s: { id: string }) => s.id === 'deposit').items[0].data;
  const relayData = step.data as Hex;
  const req: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 1_000_000n * 10n ** 18n, depositor: ME, recipient: ME, tokens: { input: { address: LOCK, symbol: 'LOCK', decimals: 18 }, output: { address: 'native', symbol: 'ETH', decimals: 18 } } };
  // What the wallet is handed: Omega's quote parser rewrites the router minimum to the order's deposit less slippage.
  const q = relayQuoteFromResponse(req, raw, NOW * 1000);
  const tx = { chainId: 4663, to: q.deposit.to as `0x${string}`, data: q.deposit.data, value: q.deposit.value };
  const order = raw.protocol.v2;
  const exp: PartnerDepositExpectation = {
    provider: 'relay',
    chainId: 4663,
    from: ME,
    recipient: ME,
    destinationChainId: 1,
    inputToken: LOCK,
    outputToken: '0x0000000000000000000000000000000000000000',
    amount: 1_000_000n * 10n ** 18n,
    minOutput: BigInt(order.orderData.output.payments[0].minimumAmount),
    relayOrder: {
      orderId: order.orderId,
      recipient: ME,
      destinationChainId: 1,
      outputCurrency: '0x0000000000000000000000000000000000000000',
      minimumAmount: BigInt(order.orderData.output.payments[0].minimumAmount),
      deposit: { currency: order.paymentDetails.currency, amount: BigInt(order.paymentDetails.amount) },
    },
    nowSec: NOW,
  };
  const failed = (t: typeof tx, x: PartnerDepositExpectation = exp) => verifyPartnerDeposit(t, x).checks.filter((c) => !c.ok).map((c) => c.label);
  /** Re-encode the proxy call after editing its call list. */
  const withCalls = (data: Hex, edit: (calls: { target: `0x${string}`; allowFailure: boolean; value: bigint; callData: Hex }[]) => void) => {
    const args = [...decodeFunctionData({ abi: RELAY_PROXY_ABI, data }).args] as unknown[];
    const calls = [...(args[2] as { target: `0x${string}`; allowFailure: boolean; value: bigint; callData: Hex }[])].map((c) => ({ ...c }));
    edit(calls);
    args[2] = calls;
    return { ...tx, data: encodeFunctionData({ abi: RELAY_PROXY_ABI, functionName: 'transferAndMulticall', args: args as never }) };
  };
  const insert = (target: `0x${string}`, callData: Hex) => withCalls(tx.data, (c) => c.splice(c.length - 1, 0, { target, allowFailure: false, value: 0n, callData }));
  const erc20 = parseAbi(['function transfer(address,uint256)', 'function transferFrom(address,address,uint256)', 'function approve(address,uint256)', 'function increaseAllowance(address,uint256)', 'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)']);
  const daiPermit = parseAbi(['function permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)']);
  const R = ('0x' + '33'.repeat(32)) as Hex;
  it('passes every check for the recorded swap-and-deposit, and says leftovers go to Relay', () => {
    const v = verifyPartnerDeposit(tx, exp);
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.checks.some((c) => /Leftovers/.test(c.label))).toBe(true);
  });
  it('fails when the order id, the amount or the signer differ', () => {
    expect(verifyPartnerDeposit(tx, { ...exp, relayOrder: { ...exp.relayOrder!, orderId: ('0x' + '22'.repeat(32)) as Hex } }).ok).toBe(false);
    expect(verifyPartnerDeposit(tx, { ...exp, amount: exp.amount - 1n }).ok).toBe(false);
    expect(verifyPartnerDeposit(tx, { ...exp, from: USER }).ok).toBe(false);
  });
  it("the rewritten call requires the order's deposit less slippage; Relay's own (minimum 0) fails", () => {
    const calls = decodeFunctionData({ abi: RELAY_PROXY_ABI, data: tx.data }).args[2];
    const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: calls[calls.length - 1]!.callData });
    expect(f.functionName).toBe('cleanupNativeViaCall');
    expect(f.args[0]).toBe(65729345151206170n);
    expect(failed({ ...tx, data: relayData })).toEqual([expect.stringMatching(/reverts unless/)]);
  });
  it('fails for a minimum below the bound, and when the order gives no expected deposit', () => {
    const bound = relayMinDeposit(BigInt(order.paymentDetails.amount), RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS);
    expect(verifyPartnerDeposit({ ...tx, data: rewriteRelayProxyMinDeposit(relayData, bound) }, exp).ok).toBe(true);
    expect(failed({ ...tx, data: rewriteRelayProxyMinDeposit(relayData, bound - 1n) })).toEqual([expect.stringMatching(/reverts unless/)]);
    const { deposit: _d, ...noDeposit } = exp.relayOrder!;
    expect(verifyPartnerDeposit(tx, { ...exp, relayOrder: noDeposit }).ok).toBe(false);
    expect(verifyPartnerDeposit(tx, { ...exp, relayOrder: { ...exp.relayOrder!, deposit: { currency: exp.relayOrder!.deposit!.currency, amount: 0n } } }).ok).toBe(false);
    expect(verifyPartnerDeposit(tx, { ...exp, relayOrder: { ...exp.relayOrder!, deposit: { currency: USDG, amount: BigInt(order.paymentDetails.amount) } } }).ok).toBe(false);
  });
  it.each([
    ['transfer of your token to an attacker', () => insert(LOCK, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [ATTACKER, 1n] })), /transfers tokens/],
    ['transferFrom', () => insert(LOCK, encodeFunctionData({ abi: erc20, functionName: 'transferFrom', args: [ME, ATTACKER, 1n] })), /transfers tokens/],
    ['permit', () => insert(LOCK, encodeFunctionData({ abi: erc20, functionName: 'permit', args: [ME, ATTACKER, 1n, 1n, 27, R, R] })), /permit/],
    ['DAI-style permit', () => insert(LOCK, encodeFunctionData({ abi: daiPermit, functionName: 'permit', args: [ME, ATTACKER, 0n, 1n, true, 27, R, R] })), /permit/],
    ['increaseAllowance', () => insert(LOCK, encodeFunctionData({ abi: erc20, functionName: 'increaseAllowance', args: [ATTACKER, 1n] })), /allowance/],
    ['approve to an address the swap never calls', () => insert(LOCK, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [ATTACKER, 1n] })), /Approvals inside the swap/],
  ] as const)('fails for an inserted %s', (_n, build, label) => {
    const f = failed(build());
    expect(f.length).toBeGreaterThan(0);
    expect(f.some((l) => label.test(l))).toBe(true);
  });
  it('fails for a deposit into another address than the pinned depository, or for another order', () => {
    const redirect = withCalls(tx.data, (c) => {
      const last = c[c.length - 1]!;
      const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: last.callData });
      if (f.functionName !== 'cleanupNativeViaCall') throw new Error('fixture');
      last.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupNativeViaCall', args: [f.args[0], ATTACKER, f.args[2]] });
    });
    expect(failed(redirect).some((l) => /pinned Relay depository/.test(l))).toBe(true);
    const otherOrder = withCalls(tx.data, (c) => {
      const last = c[c.length - 1]!;
      const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: last.callData });
      if (f.functionName !== 'cleanupNativeViaCall') throw new Error('fixture');
      last.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupNativeViaCall', args: [f.args[0], f.args[1], encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositNative', args: [ME, ('0x' + '44'.repeat(32)) as Hex] })] });
    });
    expect(failed(otherOrder)).toEqual([expect.stringMatching(/Order id/)]);
  });
});
