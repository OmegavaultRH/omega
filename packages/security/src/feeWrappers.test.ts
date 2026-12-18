/** Omega fee contract calls decode to what they move, so reviews and the analyzer see recipient and amount. Synthetic. */
import { describe, expect, it } from 'vitest';
import { buildCanonicalWithdrawEthViaOmega, buildPublicSendViaOmega, buildStealthSendViaOmega } from '@omega/chain';
import { decodeCalldata } from './decode.ts';

const W = '0x00000000000000000000000000000000000fee01' as const;
const TO = '0x00000000000000000000000000000000000b0b0b' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;

describe('Omega fee contract decoding', () => {
  it('official-bridge withdrawal through Omega decodes as a bridge to the L1 recipient', () => {
    const c = buildCanonicalWithdrawEthViaOmega(4663, W, { l1Recipient: TO, amount: 10_000n, maxFeeBps: 10, deadline: 2_000_000_000n });
    const d = decodeCalldata(c.to, c.data, c.value);
    expect(d.kind).toBe('bridge');
    expect(d.recipient).toBe(TO);
    expect(d.args.omegaMaxFeeBps).toBe(10);
  });

  it('send through Omega decodes as a transfer with the final recipient and token', () => {
    const n = decodeCalldata(W, buildPublicSendViaOmega(4663, W, { asset: null, amount: 5n, to: TO, maxFeeBps: 0, deadline: 1n }).data, 5n);
    expect(n).toMatchObject({ kind: 'native_transfer', recipient: TO, amount: 5n });
    const e = decodeCalldata(W, buildPublicSendViaOmega(4663, W, { asset: TOKEN, amount: 7n, to: TO, maxFeeBps: 10, deadline: 1n }).data, 0n);
    expect(e).toMatchObject({ kind: 'erc20_transfer', recipient: TO, token: TOKEN, amount: 7n });
    const s = decodeCalldata(W, buildStealthSendViaOmega(4663, W, { asset: null, amount: 9n, stealthAddress: TO, ephemeralPublicKey: `0x02${'ab'.repeat(32)}`, viewTag: 3, maxFeeBps: 10, deadline: 1n }).data, 9n);
    expect(s).toMatchObject({ kind: 'native_transfer', recipient: TO, amount: 9n });
  });
});
