import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address } from 'viem';
import { checkUniversalRoute, universalVenueName } from './universalSwapLive.ts';
import { v3Leg, v4Leg, UNIVERSAL_LEG_KIND } from './universalSwap.ts';
import { impactBpsFrom } from './tokenRouting.ts';
import { parseOmegaWithdrawal } from './canonicalBridge.ts';
import { feeChargerFor } from './feeWrappers.ts';
import type { ReadClient } from './read.ts';

// Synthetic addresses only.
const ADAPTER = '0x00000000000000000000000000000000000ada97' as Address;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as Address;
const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address;
const HOOK = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc' as Address;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as Address;
const T = '0xe2e0000000000000000000000000000000000a11' as Address;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as Address;

function client(answers: { fee?: number; side?: number; feeToken?: Address; disabled?: string[] }): ReadClient {
  return {
    chain: { id: 4663 },
    provider: 'synthetic',
    client: {
      readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
        if (functionName === 'currentFeeBps') return answers.fee ?? 30;
        if (functionName === 'feeSideFor') return [answers.side ?? 0, answers.feeToken ?? WETH];
        if (functionName === 'isVenue') return !(answers.disabled ?? []).includes(String(args[0]).toLowerCase());
        throw new Error(functionName);
      },
    },
  } as unknown as ReadClient;
}

describe('universal adapter live checks', () => {
  it('reads fee, fee side and venue allowlist (incl. v4 hooks)', async () => {
    const key = { currency0: '0x0000000000000000000000000000000000000000' as Address, currency1: T, fee: 0, tickSpacing: 200, hooks: HOOK };
    const route = { legs: [v4Leg(PM, key, WETH, T, WETH)] };
    const ok = await checkUniversalRoute(client({}), ADAPTER, route, WETH, T);
    expect(ok).toMatchObject({ feeBps: 30, feeSide: 'input', feeToken: WETH, blocked: [] });
    const hookOff = await checkUniversalRoute(client({ disabled: [HOOK] }), ADAPTER, route, WETH, T);
    expect(hookOff.blocked).toEqual([{ venue: HOOK, kind: 3, name: 'this Uniswap v4 pool type (hook)' }]);
    const v3Off = await checkUniversalRoute(client({ disabled: [ROUTER], side: 2, feeToken: USDG }), ADAPTER, { legs: [v3Leg(ROUTER, [T, USDG], [3000])] }, T, USDG);
    expect(v3Off).toMatchObject({ feeSide: 'output', feeToken: USDG, blocked: [{ venue: ROUTER, kind: 0, name: 'Uniswap v3' }] });
    expect(universalVenueName({ kind: UNIVERSAL_LEG_KIND.venue })).toMatch(/Pons/);
  });

  it('price impact: rate vs a tiny trade', () => {
    expect(impactBpsFrom(1000n, 990n, 1n, 1n)).toBe(100);
    expect(impactBpsFrom(1000n, 1000n, 1n, 1n)).toBe(0);
    expect(impactBpsFrom(1000n, 1100n, 1n, 1n)).toBe(0);
    expect(impactBpsFrom(0n, 1n, 1n, 1n)).toBeNull();
  });

  it('swap fee products are charged by the universal adapter when deployed', () => {
    expect(feeChargerFor(4663, 'SWAP_STANDARD', { universalSwapAdapter: ADAPTER })).toBe(ADAPTER);
    expect(feeChargerFor(4663, 'SWAP_STABLE', {})).toBeUndefined();
  });
});

describe('withdrawals through Omega', () => {
  const W = '0x00000000000000000000000000000000000c0a1e' as Address;
  const ev = parseAbi(['event CanonicalWithdrawalViaOmega(address indexed from, address indexed l1Recipient, address indexed l1Token, address l2Token, uint256 grossAmount, uint256 bridgedAmount)']);
  const log = (address: string, gross: bigint, bridged: bigint) => ({
    address,
    topics: encodeEventTopics({ abi: ev, eventName: 'CanonicalWithdrawalViaOmega', args: { from: T, l1Recipient: T, l1Token: '0x0000000000000000000000000000000000000000' } }) as `0x${string}`[],
    data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], ['0x0000000000000000000000000000000000000000', gross, bridged]),
  });
  it('reads what was sent, the fee and what crosses; only from the deployed wrapper', () => {
    expect(parseOmegaWithdrawal([log(W, 10_000n, 9_990n)], W)).toMatchObject({ grossAmount: 10_000n, bridgedAmount: 9_990n, omegaFee: 10n });
    expect(parseOmegaWithdrawal([log(ADAPTER, 10_000n, 9_990n)], W)).toBeNull();
    expect(parseOmegaWithdrawal([log(W, 10_000n, 9_990n)], undefined)).toBeNull();
    expect(parseOmegaWithdrawal([log(W, 1n, 2n)], W)).toBeNull();
  });
});
