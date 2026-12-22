/**
 * USDC on Arbitrum One (42161) and OP Mainnet (10): served only when the operator lists them (X402_CHAINS); settled
 * exactly like USDC on Base (EIP-3009, EIP-712 domain "USD Coin" / "2"). Ethereum is not offered.
 */
import { describe, expect, it } from 'vitest';
import { createFacilitator, FacilitatorConfigError } from './facilitator.ts';
import { CHAIN_IDS, chainOfNetwork, DEFAULT_CHAIN_IDS, NETWORKS, type ChainId } from './chains.ts';
import { ANVIL_KEYS, eip3009Body, FakeChain, NOW_MS, PAYER, SELLER, SETTLER } from './testkit.ts';

describe('next chains', () => {
  it('knows USDC on Arbitrum One and OP Mainnet; serves Base and Robinhood Chain unless told otherwise; never Ethereum', () => {
    expect(CHAIN_IDS).toEqual([8453, 4663, 42161, 10, 130]);
    expect(NETWORKS[130].token).toMatchObject({ address: '0x078D782b760474a361dDA0AF3839290b0EF57AD6', name: 'USDC', version: '2' });
    expect(DEFAULT_CHAIN_IDS).toEqual([8453, 4663]);
    expect(NETWORKS[42161].token).toMatchObject({ address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', name: 'USD Coin', version: '2', decimals: 6 });
    expect(NETWORKS[10].token).toMatchObject({ address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', symbol: 'USDC', name: 'USD Coin', version: '2', decimals: 6 });
    expect([chainOfNetwork('eip155:42161', 2), chainOfNetwork('arbitrum', 1), chainOfNetwork('optimism', 1), chainOfNetwork('eip155:10', 2), chainOfNetwork('arbitrum', 2), chainOfNetwork('eip155:1', 2)]).toEqual([42161, 42161, 10, 10, null, null]);
    const f = createFacilitator({ verifyOnly: true, chains: { 8453: { io: new FakeChain(8453) }, 4663: { io: new FakeChain(4663) } } });
    expect(f.supported().kinds.map((k) => k.network)).not.toContain('eip155:42161');
    expect(() => createFacilitator({ verifyOnly: true, chains: { 1: { io: new FakeChain(8453) } } as never })).toThrow(FacilitatorConfigError);
  });

  for (const chainId of [42161, 10, 130] as ChainId[]) {
    for (const version of [1, 2] as const) {
      it(`settles a USDC authorization on ${NETWORKS[chainId].label}, x402 version ${version}, once`, async () => {
        const c = new FakeChain(chainId, { sender: SETTLER });
        c.fund(PAYER.address, 1_000_000n);
        const f = createFacilitator({ chains: { [chainId]: { io: c } }, now: () => NOW_MS, settlementKey: ANVIL_KEYS.settlement });
        expect(f.supported().kinds.map((k) => k.network)).toContain(version === 2 ? `eip155:${chainId}` : NETWORKS[chainId].v1Name);
        const body = await eip3009Body(c, version);
        expect(await f.verify(body)).toEqual({ isValid: true, payer: PAYER.address });
        const s = await f.settle(body);
        expect(s).toMatchObject({ success: true, network: version === 2 ? `eip155:${chainId}` : NETWORKS[chainId].v1Name, amount: '10000' });
        expect(c.balances.get(SELLER.toLowerCase())).toBe(10_000n);
        expect((await f.settle(body)).success).toBe(false);
      });
    }
  }
});
