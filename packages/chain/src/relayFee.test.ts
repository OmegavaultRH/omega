import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { RELAY_DEPOSITORY_ABI, relayQuoteFromResponse, type RelayQuote } from './relay.ts';
import { buildRelayDepositViaOmega, decodeRelayFeeWrapperCall, relayFeeWrapperAddress, relayWrapperFee, splitRelayAmount } from './relayFee.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/partner/${n}`, import.meta.url), 'utf8'));
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const W = '0x00000000000000000000000000000000000e1a01' as const;
const NOW = 1797277600_000;

/** A Relay fixture re-cut for an exact deposit amount (what the app asks Relay for when the wrapper adds the fee). */
function relayFixtureFor(name: string, deposit: bigint) {
  const raw = fx(name);
  raw.details.currencyIn.amount = deposit.toString();
  if (raw.protocol?.v2?.paymentDetails) raw.protocol.v2.paymentDetails.amount = deposit.toString();
  for (const s of raw.steps) {
    const t = s.items[0].data;
    if (s.id === 'approve') {
      const d = decodeFunctionData({ abi: erc20Abi, data: t.data as Hex });
      t.data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [d.args[0] as `0x${string}`, deposit] });
    } else if (s.id === 'deposit') {
      const d = decodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, data: t.data as Hex });
      if (d.functionName === 'depositNative') t.value = deposit.toString();
      else t.data = encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositErc20', args: [d.args[0], d.args[1], deposit, d.args[3]] });
    }
  }
  return raw;
}

const quote = (asset: 'ETH' | 'USDG', deposit: bigint): RelayQuote =>
  relayQuoteFromResponse({ originChainId: 4663, destinationChainId: 1, asset, amount: deposit, depositor: DEAD, recipient: DEAD }, relayFixtureFor(asset === 'ETH' ? 'relay-quote-eth-4663-1.json' : 'relay-quote-usdg-4663-1.json', deposit), NOW);

describe('Omega Relay fee wrapper (client side)', () => {
  it('is deployed on 4663 (2026-12-18, tx 0x7885c3fb…8d0e)', () => {
    expect(relayFeeWrapperAddress(4663)).toBe('0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87');
  });

  it('fee on top = floor(deposit × bps / 10 000), as the contract computes it', () => {
    expect(relayWrapperFee(10n ** 18n, 10)).toBe(10n ** 15n);
    expect(relayWrapperFee(9_999n, 1)).toBe(0n);
    expect(() => relayWrapperFee(1n, 101)).toThrow();
  });

  it('splitRelayAmount: deposit + fee ≤ gross, and the deposit is the largest that fits', () => {
    for (const bps of [0, 1, 10, 37, 100]) {
      for (const gross of [1n, 2n, 999n, 10_001n, 123_456_789n, 10n ** 17n, 10n ** 18n + 7n]) {
        if (bps === 100 && gross < 2n) continue;
        let s;
        try {
          s = splitRelayAmount(gross, bps);
        } catch {
          continue;
        }
        expect(s.deposit + s.fee).toBe(s.total);
        expect(s.total <= gross).toBe(true);
        expect(s.deposit + 1n + relayWrapperFee(s.deposit + 1n, bps) > gross).toBe(true);
      }
    }
    expect(splitRelayAmount(10n ** 17n, 10)).toEqual({ deposit: 99_900_099_900_099_901n, fee: 99_900_099_900_099n, total: 10n ** 17n });
  });

  it('ETH: one wrapper call with the exact order amount, order id and value = deposit + max fee', () => {
    const s = splitRelayAmount(10n ** 17n, 10);
    const q = quote('ETH', s.deposit);
    const b = buildRelayDepositViaOmega(q, W, 10, 1_800_000_000n);
    expect(b.approve).toBeUndefined();
    expect(b.deposit.to.toLowerCase()).toBe(W);
    expect(b.deposit.value).toBe(s.deposit + s.fee);
    const d = decodeRelayFeeWrapperCall(b.deposit.data)!;
    expect(d).toMatchObject({ fn: 'relayDepositNative', orderId: q.orderId, depositAmount: s.deposit, maxFeeBps: 10, deadline: 1_800_000_000n });
  });

  it('USDG: exact approval of deposit + max fee to the wrapper, then depositErc20', () => {
    const q = quote('USDG', 9_990_009n);
    const b = buildRelayDepositViaOmega(q, W, 10, 1_800_000_000n);
    const a = decodeFunctionData({ abi: erc20Abi, data: b.approve!.data });
    expect(a.args).toEqual([expect.stringMatching(/e1a01$/i), 9_990_009n + 9_990n]);
    expect(decodeRelayFeeWrapperCall(b.deposit.data)).toMatchObject({ fn: 'relayDepositErc20', token: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', depositAmount: 9_990_009n, orderId: q.orderId });
    expect(b.deposit.value).toBe(0n);
  });

  it('refuses: not deployed, a quote with a Relay app fee, a bad max fee', () => {
    const q = quote('ETH', 10n ** 17n);
    expect(() => buildRelayDepositViaOmega(q, undefined, 10, 1n)).toThrow(/not deployed/);
    expect(() => buildRelayDepositViaOmega({ ...q, fees: { ...q.fees, app: 1n } }, W, 10, 1n)).toThrow(/no Relay app fee/);
    expect(() => buildRelayDepositViaOmega(q, W, 101, 1n)).toThrow();
  });

  it('decoder: Relay depository calls are not wrapper calls', () => {
    const q = quote('ETH', 10n ** 17n);
    expect(decodeRelayFeeWrapperCall(q.deposit.data)).toBeNull();
    expect(decodeRelayFeeWrapperCall('0x')).toBeNull();
  });
});
