import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, erc20Abi, getAddress, toFunctionSelector, type Abi } from 'viem';
import {
  OMEGA_ACROSS_FEE_WRAPPER_ABI,
  OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI,
  OMEGA_FEE_WRAPPER_DEPLOYMENTS,
  OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI,
  OMEGA_L1_FEE_FORWARDER_ABI,
  OMEGA_TRANSFER_FEE_ROUTER_ABI,
  buildAcrossDepositViaOmega,
  buildCanonicalWithdrawErc20ViaOmega,
  buildCanonicalWithdrawEthViaOmega,
  buildDirectFeeTransfer,
  buildL1DepositErc20ViaOmega,
  buildL1DepositEthViaOmega,
  buildPublicSendViaOmega,
  buildStealthSendViaOmega,
  buildWrapperApproval,
  decodeFeeWrapperCall,
  feeDeadline,
  omegaFeeLine,
  supportsAtomicBatch,
  walletSendCallsRequest,
  wrapperFee,
} from './feeWrappers.ts';

const W = '0x00000000000000000000000000000000000fee10' as const;
const USER = '0x00000000000000000000000000000000000a11ce' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const SINK = '0x00000000000000000000000000000000000fee11' as const;
const GAS = { maxSubmissionCost: 50_000_000_000_000n, gasLimit: 100_000n, maxFeePerGas: 100_000_000n };

describe('Omega fee wrappers', () => {
  it('ABI selectors exist in the compiled contracts (when built)', () => {
    const pairs: [string, Abi][] = [
      ['OmegaAcrossFeeWrapper', OMEGA_ACROSS_FEE_WRAPPER_ABI],
      ['OmegaCanonicalWithdrawFeeWrapper', OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI],
      ['OmegaL1BridgeFeeWrapper', OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI],
      ['OmegaL1FeeForwarder', OMEGA_L1_FEE_FORWARDER_ABI],
      ['OmegaTransferFeeRouter', OMEGA_TRANSFER_FEE_ROUTER_ABI],
    ];
    for (const [name, abi] of pairs) {
      const art = new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url);
      if (!existsSync(art)) continue;
      const compiled = JSON.parse(readFileSync(art, 'utf8')).abi as Abi;
      const sel = new Set(compiled.filter((x) => x.type === 'function').map((f) => toFunctionSelector(f as never)));
      for (const f of abi.filter((x) => x.type === 'function')) expect(sel.has(toFunctionSelector(f as never)), `${name}.${f.name}`).toBe(true);
    }
  });

  it('4663 wrappers come from the live deployment; Ethereum has none yet', () => {
    expect(OMEGA_FEE_WRAPPER_DEPLOYMENTS[4663]).toEqual({
      feeConfig: '0x63380b032F05Cfe174beb0e70C843870C8F67aD2',
      acrossWrapper: '0x4925669B7F9eF4B11FaB16e80d25d1768b10990B',
      canonicalWithdrawWrapper: '0x904E810CA143dc14769256438B05E2D7364B98f2',
      transferRouter: '0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b',
      bridgeFeeSink: '0x187fd516686b65EdE81816F37dbA2091F4df2052',
      paymentsFeeSink: '0xb5f35AA91708c4F545b3510ADAeb8b334f443A69',
      universalSwapAdapter: '0xdD17F1512e0613557eC0df630fC0ecFc8C747250',
    });
    // Ethereum-side wrappers (deployed 2026-12-18): deposits into Robinhood Chain. No canonical withdraw wrapper on L1.
    expect(OMEGA_FEE_WRAPPER_DEPLOYMENTS[1]).toEqual({
      feeConfig: '0x94A4c869f80da278305D91D6D46985E10A89CD82',
      acrossWrapper: '0x34205fC63e418e7a1C1E0561a3b048678e07bCBB',
      l1BridgeWrapper: '0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB',
      l1FeeForwarder: '0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294',
    });
    expect(() => buildCanonicalWithdrawEthViaOmega(1, OMEGA_FEE_WRAPPER_DEPLOYMENTS[1]!.canonicalWithdrawWrapper, { l1Recipient: USER, amount: 1n, maxFeeBps: 10, deadline: 1n })).toThrow(/not deployed/);
    const c = buildCanonicalWithdrawEthViaOmega(4663, OMEGA_FEE_WRAPPER_DEPLOYMENTS[4663]!.canonicalWithdrawWrapper, { l1Recipient: USER, amount: 1n, maxFeeBps: 10, deadline: 1n });
    expect(c.to.toLowerCase()).toBe('0x904e810ca143dc14769256438b05e2d7364b98f2');
  });

  it('fee math and the review line', () => {
    expect(wrapperFee(1_000_000n, 10)).toEqual({ fee: 1_000n, net: 999_000n });
    expect(wrapperFee(999n, 10)).toEqual({ fee: 0n, net: 999n });
    expect(() => wrapperFee(1n, 101)).toThrow();
    expect(omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: 1_000_000n, bps: 10, deployed: false })).toMatchObject({ charged: false, fee: 0n, net: 1_000_000n, text: "None yet. 0.10% once Omega's fee contracts are live." });
    expect(omegaFeeLine({ product: 'PUBLIC_SEND', amount: 5n, bps: 0, deployed: true }).text).toBe('None (0.00%)');
    expect(omegaFeeLine({ product: 'STEALTH_SEND', amount: 1_000_000n, bps: 10, deployed: true, format: (v) => `${v} u` })).toMatchObject({ charged: true, fee: 1_000n, text: '0.10% (1000 u)' });
    expect(feeDeadline(1_000_000)).toBe(BigInt(1000 + 1200));
  });

  it('every builder round-trips through the decoder with the user as beneficiary', () => {
    const a = buildAcrossDepositViaOmega(4663, W, { recipient: USER, inputToken: TOKEN, outputToken: TOKEN, inputAmount: 1000n, outputAmount: 990n, destinationChainId: 1, exclusiveRelayer: '0x0000000000000000000000000000000000000000', quoteTimestamp: 1, fillDeadline: 2, exclusivityDeadline: 0 }, true, 10, 99n);
    expect(a.value).toBe(1000n);
    expect(decodeFeeWrapperCall(a.data)).toMatchObject({ fn: 'acrossDeposit', recipient: USER, inputAmount: 1000n, outputAmount: 990n, maxFeeBps: 10, deadline: 99n });
    const we = buildCanonicalWithdrawEthViaOmega(4663, W, { l1Recipient: USER, amount: 5n, maxFeeBps: 10, deadline: 9n });
    expect(we.value).toBe(5n);
    expect(decodeFeeWrapperCall(we.data)).toEqual({ fn: 'withdrawEth', l1Recipient: USER, maxFeeBps: 10, deadline: 9n });
    expect(decodeFeeWrapperCall(buildCanonicalWithdrawErc20ViaOmega(4663, W, { l1Token: TOKEN, amount: 7n, l1Recipient: USER, maxFeeBps: 10, deadline: 9n }).data)).toMatchObject({ fn: 'withdrawErc20', amount: 7n, l1Recipient: USER });
    const de = buildL1DepositEthViaOmega(W, { l2Recipient: USER, amount: 10n ** 18n, gas: GAS, maxFeeBps: 10, deadline: 9n });
    expect(de.chainId).toBe(1);
    expect(de.value).toBe(10n ** 18n + GAS.maxSubmissionCost + GAS.gasLimit * GAS.maxFeePerGas);
    expect(decodeFeeWrapperCall(de.data)).toMatchObject({ fn: 'depositEth', l2Recipient: USER, amount: 10n ** 18n, gas: GAS });
    const d2 = buildL1DepositErc20ViaOmega(W, { l1Token: TOKEN, amount: 3n, l2Recipient: USER, gas: GAS, maxFeeBps: 10, deadline: 9n });
    expect(d2.value).toBe(GAS.maxSubmissionCost + GAS.gasLimit * GAS.maxFeePerGas);
    expect(decodeFeeWrapperCall(d2.data)).toMatchObject({ fn: 'depositErc20', l2Recipient: USER });
    expect(() => buildL1DepositEthViaOmega(W, { l2Recipient: USER, amount: 1n, gas: { ...GAS, gasLimit: 1n }, maxFeeBps: 10, deadline: 9n })).toThrow(/real estimate/);
    expect(decodeFeeWrapperCall(buildPublicSendViaOmega(4663, W, { asset: null, amount: 4n, to: USER, maxFeeBps: 0, deadline: 9n }).data)).toMatchObject({ fn: 'send', asset: null, to: USER });
    const eph = `0x02${'11'.repeat(32)}` as const;
    const st = buildStealthSendViaOmega(4663, W, { asset: TOKEN, amount: 4n, stealthAddress: USER, ephemeralPublicKey: eph, viewTag: 7, maxFeeBps: 10, deadline: 9n });
    expect(st.value).toBe(0n);
    expect(decodeFeeWrapperCall(st.data)).toMatchObject({ fn: 'sendStealth', asset: TOKEN, stealthAddress: USER, viewTag: 7, announceAsset: false });
    expect(() => buildStealthSendViaOmega(4663, W, { asset: null, amount: 1n, stealthAddress: USER, ephemeralPublicKey: '0x04', viewTag: 1, maxFeeBps: 10, deadline: 1n })).toThrow();
    expect(() => buildPublicSendViaOmega(4663, W, { asset: null, amount: 1n, to: USER, maxFeeBps: 101, deadline: 1n })).toThrow();
    expect(decodeFeeWrapperCall('0x12345678')).toBeNull();
  });

  it('direct fee transfer and approvals are exact', () => {
    const t = buildDirectFeeTransfer(4663, SINK, { asset: TOKEN, fee: 12n, product: 'HOODLOCK_LOCK' });
    expect(decodeFunctionData({ abi: erc20Abi, data: t.data }).args).toEqual([getAddress(SINK), 12n]);
    expect(buildDirectFeeTransfer(4663, SINK, { asset: null, fee: 3n, product: 'VAULT_CREATE' })).toMatchObject({ value: 3n, data: '0x' });
    expect(() => buildDirectFeeTransfer(4663, SINK, { asset: TOKEN, fee: 0n, product: 'HOODLOCK_LOCK' })).toThrow();
    expect(decodeFunctionData({ abi: erc20Abi, data: buildWrapperApproval(4663, TOKEN, W, 77n).data }).args[1]).toBe(77n);
  });

  it('EIP-5792 batch request and capability check', () => {
    const r = walletSendCallsRequest(4663, USER, [{ to: TOKEN, data: '0xabcd' }, { to: SINK, value: 5n }]);
    expect(r.method).toBe('wallet_sendCalls');
    expect(r.params[0]).toMatchObject({ version: '2.0.0', chainId: '0x1237', atomicRequired: true, calls: [{ data: '0xabcd' }, { value: '0x5' }] });
    expect(supportsAtomicBatch({ '0x1237': { atomic: { status: 'supported' } } }, 4663)).toBe(true);
    expect(supportsAtomicBatch({ '0x1237': { atomic: { status: 'unsupported' } } }, 4663)).toBe(false);
    expect(supportsAtomicBatch({ '0x1237': { atomicBatch: { supported: true } } }, 4663)).toBe(true);
    expect(supportsAtomicBatch(null, 4663)).toBe(false);
    expect(() => walletSendCallsRequest(1, USER, [])).toThrow();
  });
});
