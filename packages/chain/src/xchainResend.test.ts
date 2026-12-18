/** RT3-X-01 client side: resendMessage builder and decoder. Synthetic addresses and values. */
import { describe, expect, it } from 'vitest';
import { toFunctionSelector } from 'viem';
import { OMEGA_XCHAIN_ENDPOINT_ABI, buildXChainResend, decodeXChainCall, xchainIntentId, type XChainIntent } from './xchain.ts';

const IT: XChainIntent = {
  srcChainId: 4663n,
  srcEndpoint: '0x00000000000000000000000000000000000a11ce',
  dstChainId: 1n,
  dstEndpoint: '0x0000000000000000000000000000000000000b0b',
  nonce: 9n,
  depositor: '0x000000000000000000000000000000000000dead',
  inputAsset: '0x0000000000000000000000000000000000000000',
  inputAmount: 999n,
  feeAmount: 1n,
  outputAsset: '0x0000000000000000000000000000000000000000',
  outputAmount: 990n,
  recipient: '0x000000000000000000000000000000000000beef',
  fillDeadline: 1_800_003_600n,
};
const GAS = { maxSubmissionCost: 10n ** 12n, gasLimit: 300_000n, maxFeePerGas: 2n * 10n ** 7n };

describe('RT3-X-01 resendMessage', () => {
  it('has the contract selector resendMessage(bytes32,bytes)', () => {
    const f = OMEGA_XCHAIN_ENDPOINT_ABI.find((x) => x.type === 'function' && x.name === 'resendMessage');
    expect(f && toFunctionSelector(f as never)).toBe(toFunctionSelector('resendMessage(bytes32,bytes)'));
  });

  it('on Ethereum: sent to the destination endpoint with the retryable gas as value; round-trips through the decoder', () => {
    const b = buildXChainResend(IT, GAS);
    expect(b.chainId).toBe(1);
    expect(b.to.toLowerCase()).toBe(IT.dstEndpoint);
    expect(b.value).toBe(GAS.maxSubmissionCost + GAS.gasLimit * GAS.maxFeePerGas);
    const d = decodeXChainCall(b.data);
    expect(d).toMatchObject({ fn: 'resendMessage', intentId: xchainIntentId(IT) });
    expect(() => buildXChainResend(IT)).toThrow(/retryable gas/);
  });

  it('on Robinhood Chain: empty transport, no value', () => {
    const b = buildXChainResend({ ...IT, srcChainId: 1n, dstChainId: 4663n });
    expect(b.value).toBe(0n);
    expect(decodeXChainCall(b.data)).toMatchObject({ fn: 'resendMessage', transport: '0x' });
  });
});
