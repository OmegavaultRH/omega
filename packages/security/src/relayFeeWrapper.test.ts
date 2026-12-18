/**
 * Omega Relay fee wrapper (add-on, docs/relay-fee.md): the review decodes the wrapper call and checks it against the
 * request and Relay's order; every tampered field fails a check. The generic decoder names it a bridge deposit with
 * the Omega fee cap.
 */
import { encodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { OMEGA_RELAY_FEE_WRAPPER_ABI } from '@omega/chain';
import { verifyPartnerApproval, verifyPartnerDeposit, type PartnerDepositExpectation } from './partnerBridge.ts';
import { decodeCalldata } from './decode.ts';

const W = '0x00000000000000000000000000000000000e1a01' as const;
const USER = '0x000000000000000000000000000000000000dEaD' as const;
const ORDER = `0x${'ab'.repeat(32)}` as Hex;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const NOW = 1_797_277_600;
const DEPOSIT = 99_900_099_900_099_901n;
const FEE = (DEPOSIT * 10n) / 10_000n;

const exp = (over: Partial<PartnerDepositExpectation> = {}): PartnerDepositExpectation => ({
  provider: 'relay',
  chainId: 4663,
  from: USER,
  recipient: USER,
  destinationChainId: 1,
  inputToken: 'native',
  outputToken: '0x0000000000000000000000000000000000000000',
  amount: DEPOSIT,
  minOutput: 1n,
  relayOrder: { orderId: ORDER, recipient: USER, destinationChainId: 1, outputCurrency: '0x0000000000000000000000000000000000000000', minimumAmount: 1n },
  viaOmega: { wrapper: W, maxFeeBps: 10 },
  nowSec: NOW,
  ...over,
});
const native = (o: { order?: Hex; amount?: bigint; maxFeeBps?: number; deadline?: bigint } = {}) =>
  encodeFunctionData({ abi: OMEGA_RELAY_FEE_WRAPPER_ABI, functionName: 'depositNative', args: [o.order ?? ORDER, o.amount ?? DEPOSIT, o.maxFeeBps ?? 10, o.deadline ?? BigInt(NOW + 1200)] });
const tx = (data: Hex, value = DEPOSIT + FEE, to: `0x${string}` = W) => ({ chainId: 4663, to, data, value });

describe('Relay deposit through the Omega Relay contract', () => {
  it('a correct call passes every check', () => {
    const v = verifyPartnerDeposit(tx(native()), exp());
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it.each([
    ['another contract', tx(native(), DEPOSIT + FEE, '0x00000000000000000000000000000000000bad01')],
    ['another order', tx(native({ order: `0x${'cd'.repeat(32)}` }))],
    ['a different deposit amount', tx(native({ amount: DEPOSIT - 1n }))],
    ['a higher fee cap', tx(native({ maxFeeBps: 50 }))],
    ['more ETH than deposit + fee', tx(native(), DEPOSIT + FEE + 1n)],
    ['an expired request', tx(native({ deadline: BigInt(NOW - 1) }))],
  ])('refuses %s', (_n, t) => {
    expect(verifyPartnerDeposit(t, exp()).ok).toBe(false);
  });

  it("refuses when Relay's order names another recipient", () => {
    expect(verifyPartnerDeposit(tx(native()), exp({ relayOrder: { orderId: ORDER, recipient: '0x00000000000000000000000000000000000bad02', destinationChainId: 1, outputCurrency: '0x0000000000000000000000000000000000000000', minimumAmount: 1n } })).ok).toBe(false);
  });

  it('ERC-20: token, exact amount, no ETH; approval only to the Omega Relay contract', () => {
    const data = encodeFunctionData({ abi: OMEGA_RELAY_FEE_WRAPPER_ABI, functionName: 'depositErc20', args: [USDG, 9_990_009n, ORDER, 10, BigInt(NOW + 1200)] });
    const e = exp({ inputToken: USDG, amount: 9_990_009n, outputToken: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', relayOrder: { orderId: ORDER, recipient: USER, destinationChainId: 1, outputCurrency: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', minimumAmount: 1n } });
    expect(verifyPartnerDeposit(tx(data, 0n), e).ok).toBe(true);
    expect(verifyPartnerDeposit(tx(data, 1n), e).ok).toBe(false);
    const approve = (spender: `0x${string}`) => ({ chainId: 4663, to: USDG, value: 0n, data: encodeFunctionData({ abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const, functionName: 'approve', args: [spender, 9_999_999n] }) });
    expect(verifyPartnerApproval(approve(W), { provider: 'relay', chainId: 4663, token: USDG, amount: 9_999_999n, omegaWrapper: W }).ok).toBe(true);
    expect(verifyPartnerApproval(approve('0x4cd00e387622c35bddb9b4c962c136462338bc31'), { provider: 'relay', chainId: 4663, token: USDG, amount: 9_999_999n, omegaWrapper: W }).ok).toBe(false);
  });

  it('the generic decoder names it a bridge deposit with the Omega fee cap', () => {
    const d = decodeCalldata(W, native(), DEPOSIT + FEE);
    expect(d.kind).toBe('bridge');
    expect(d.args).toMatchObject({ omegaFeeWrapper: true, omegaMaxFeeBps: 10, relayOrderId: ORDER, depositAmount: DEPOSIT });
    expect(d.amount).toBe(DEPOSIT);
  });
});
