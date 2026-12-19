/**
 * Send tab with the Omega fee (PUBLIC_SEND), checked against the transaction the browser extension builds: a plain
 * transfer while the live rate is 0, otherwise the Omega send contract (fee taken in the same transaction), with an
 * exact-amount permission first for a token. Pure; no network.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildPublicSendViaOmega, feeChargerFor, feeDeadline, OMEGA_TRANSFER_FEE_ROUTER_ABI } from '@omega/chain';
import { planPublicSend, publicSendIntent, sendFeeCharger, type SendAsset, type SendFee } from '../src/lib/sendIntent';
import { registryTokens } from '../src/lib/anyToken';
import { DEMO_ADDR } from '../src/lib/demoAddresses';

const ME = DEMO_ADDR.savings as `0x${string}`;
const FRIEND = DEMO_ADDR.exchange as `0x${string}`;
const USDG = registryTokens().find((t) => t.symbol === 'USDG')!;
const USDG_ASSET: SendAsset = { symbol: 'USDG', address: USDG.address, decimals: USDG.decimals };
const ETH: SendAsset = { symbol: 'ETH' };
const ROUTER = feeChargerFor(4663, 'PUBLIC_SEND')!;
const NOW = 1797277600_000;
const live = (bps: number): SendFee => ({ deployed: true, bps, charger: ROUTER });

describe('public send and the live Omega fee', () => {
  it('the Omega send contract is deployed on Robinhood Chain', () => {
    expect(ROUTER).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('rate 0, or the fee table not live: a plain transfer, exactly as before', () => {
    for (const fee of [live(0), { deployed: false, bps: 10 } as SendFee]) {
      const p = planPublicSend(ME, FRIEND, ETH, 10n ** 17n, fee, undefined, NOW);
      expect(p).toMatchObject({ step: 'send', viaOmega: false });
      expect(p.intent).toEqual(publicSendIntent(ME, FRIEND, ETH, 10n ** 17n));
    }
    expect(planPublicSend(ME, FRIEND, USDG_ASSET, 1_000_000n, live(0), undefined, NOW).intent).toEqual(publicSendIntent(ME, FRIEND, USDG_ASSET, 1_000_000n));
  });

  it('ETH with a live rate: one transaction through the Omega send contract, the same calldata the extension builds', () => {
    const p = planPublicSend(ME, FRIEND, ETH, 10n ** 17n, live(10), undefined, NOW);
    const ext = buildPublicSendViaOmega(4663, ROUTER, { asset: null, amount: 10n ** 17n, to: getAddress(FRIEND), maxFeeBps: 10, deadline: feeDeadline(NOW) });
    expect(p.step).toBe('send');
    expect(p.viaOmega).toBe(true);
    expect([p.intent.to, p.intent.data, p.intent.value]).toEqual([ext.to, ext.data, ext.value]);
    expect(p.intent.value).toBe(10n ** 17n);
    expect(p.intent.material).toMatchObject({ to: ROUTER.toLowerCase(), recipient: FRIEND.toLowerCase(), amountRaw: (10n ** 17n).toString(), valueRaw: (10n ** 17n).toString() });
    const d = decodeFunctionData({ abi: OMEGA_TRANSFER_FEE_ROUTER_ABI, data: p.intent.data! });
    expect(d.functionName).toBe('send');
    expect(d.args.slice(0, 4)).toEqual(['0x0000000000000000000000000000000000000000', 10n ** 17n, getAddress(FRIEND), 10]);
  });

  it('a token with a live rate: an exact permission for the send contract first, then the send through it', () => {
    const first = planPublicSend(ME, FRIEND, USDG_ASSET, 1_000_000n, live(10), 0n, NOW);
    expect(first.step).toBe('approve');
    expect(first.intent.to).toBe(USDG.address);
    expect(first.intent.kind).toBe('approve');
    const a = decodeFunctionData({ abi: erc20Abi, data: first.intent.data! });
    expect([String(a.args[0]).toLowerCase(), a.args[1]]).toEqual([ROUTER.toLowerCase(), 1_000_000n]);
    expect(first.intent.material.recipient).toBe(ROUTER.toLowerCase());
    const then = planPublicSend(ME, FRIEND, USDG_ASSET, 1_000_000n, live(10), 1_000_000n, NOW);
    expect(then.step).toBe('send');
    expect(then.intent.to).toBe(ROUTER);
    expect(then.intent.value).toBe(0n);
    expect(then.intent.data).toBe(encodeFunctionData({ abi: OMEGA_TRANSFER_FEE_ROUTER_ABI, functionName: 'send', args: [getAddress(USDG.address), 1_000_000n, getAddress(FRIEND), 10, feeDeadline(NOW)] }));
  });

  it('a charged fee with no known send contract refuses instead of sending without it', () => {
    expect(() => sendFeeCharger({ deployed: true, bps: 10 }, 'PUBLIC_SEND', 10n ** 17n)).toThrow(/not known/);
    expect(sendFeeCharger({ deployed: true, bps: 10 }, 'PUBLIC_SEND', 1n)).toBeNull(); // the fee rounds to 0: nothing charged
  });
});
