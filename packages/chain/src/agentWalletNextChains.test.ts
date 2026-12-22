/**
 * Agent wallets on Arbitrum One, OP Mainnet and Ethereum once their deployments files hold the factories: the same
 * code paths as on Base, switched on by the record alone (deployments.ts mocked here with a deployed record).
 */
import { getAddress } from 'viem';
import { describe, expect, it, vi } from 'vitest';

const V1 = '0x00000000000000000000000000000000000a1001';
const V2 = '0x00000000000000000000000000000000000a1002';
const ROUTER = '0x00000000000000000000000000000000000a1003';
vi.mock('./deployments.ts', async (orig) => {
  const real = await orig<typeof import('./deployments.ts')>();
  const fake: Record<number, Record<string, string>> = { 42161: { agentWalletFactory: V1, agentWalletFactoryV2: V2, swapRouter: ROUTER, feeConfig: ROUTER, paymentsFeeSink: ROUTER } };
  return { ...real, omegaDeployment: (chainId: number, key: string) => fake[chainId]?.[key] ?? real.omegaDeployment(chainId, key) };
});

const { agentWalletCreateFactory, agentWalletFactory, agentChainsDeployed, AGENT_CHAINS } = await import('./agentWallet.ts');
const { AGENT_WALLET_V2_SPOKE_POOLS, agentWalletFactoryV2 } = await import('./agentWalletV2.ts');
const { remoteFeatureDeployed } = await import('./remoteChains.ts');

describe('agent wallets on the next chains, deployed', () => {
  it('open on Arbitrum One from its record only; OP Mainnet and Ethereum stay closed', () => {
    expect(AGENT_CHAINS[42161]?.name).toBe('Arbitrum One');
    expect(agentWalletFactory(42161)).toBe(V1);
    expect(agentWalletFactoryV2(42161)?.toLowerCase()).toBe(V2);
    expect(agentWalletCreateFactory(42161)).toEqual({ factory: expect.stringMatching(/a1002$/i), version: 2 });
    expect(remoteFeatureDeployed(42161, 'agentWallets')).toBe(true);
    expect(remoteFeatureDeployed(42161, 'agentWalletsV2')).toBe(true);
    expect(agentChainsDeployed()).toContain(42161);
    for (const id of [10, 1]) {
      expect(agentWalletCreateFactory(id)).toBeUndefined();
      expect(agentChainsDeployed()).not.toContain(id);
    }
  });

  it('know each chain’s Across SpokePool for the v2 default rules', () => {
    expect(AGENT_WALLET_V2_SPOKE_POOLS[42161]).toBe(getAddress('0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A'));
    expect(AGENT_WALLET_V2_SPOKE_POOLS[10]).toBe(getAddress('0x6f26Bf09B1C792e3228e5467807a900A503c0281'));
    expect(AGENT_WALLET_V2_SPOKE_POOLS[1]).toBe(getAddress('0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5'));
    expect(AGENT_WALLET_V2_SPOKE_POOLS[8453]).toBe(getAddress('0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64'));
  });
});
