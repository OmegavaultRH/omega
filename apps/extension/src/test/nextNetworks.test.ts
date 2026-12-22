/**
 * The next networks (Arbitrum One, OP Mainnet, Unichain, Ethereum) in the extension: nothing is offered before the
 * network's deployment record exists; with one (Arbitrum One, mocked: the core and the swap router), the extension
 * offers Base's flows there in dev builds (capped at `local` until the extension is released), with Arbitrum's tokens
 * and gas cap. Nothing touches a network.
 */
import { describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ arbitrum: false }));
const ARB = vi.hoisted(() => {
  const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  return {
    format: 'omega-deployments/1',
    chainId: 42161,
    deployer: '0x9E698A48C9A6009559E235271683990D40F4aB75',
    planHash: `0x${'11'.repeat(32)}`,
    configSha256: `0x${'22'.repeat(32)}`,
    deployedAt: '2026-12-22T00:00:00.000Z',
    contracts: { assetRegistry: a(0xa1), feeCollector: a(0xa2), feeConfig: a(0xa3), feeForwarder: a(0xa4), mldsaVerifier: a(0xa5), paymentsFeeSink: a(0xa6), privacyFeeSink: a(0xa7), swapFeeAdapter: a(0xa8), swapRouter: a(0xa9), vaultFactory: a(0xaa) },
    transactions: [],
  };
});
vi.mock('../../../../packages/chain/src/deployments.42161.ts', () => ({
  get DEPLOYMENTS_42161() {
    return flags.arbitrum ? ARB : null;
  },
}));

async function load(arbitrum: boolean) {
  flags.arbitrum = arbitrum;
  vi.resetModules();
  const net = await import('../shared/baseNetwork.ts');
  const chain = await import('../ui/lib/chain.ts');
  const nets = await import('../ui/lib/networks.ts');
  return { ...net, ...chain, ...nets };
}

describe('next networks in the extension', () => {
  it('before any deployment record: only Robinhood Chain, Base and the testnet are network choices; no next-network jobs', async () => {
    const m = await load(false);
    for (const f of ['dev', 'prod'] as const) {
      expect(m.selectableRemoteChains(f)).toEqual(m.baseSelectable(f) ? [8453] : []);
      expect(m.remoteJobChains(f)).toEqual(m.baseJobChains(f));
      for (const id of [42161, 10, 130, 1]) for (const op of ['discover', 'send', 'swap'] as const) expect(m.remoteOffers(id, op, f)).toBe(false);
    }
    expect(m.networkChoices('dev')).not.toContain(42161);
    expect(m.swapSupported(42161)).toBe(false);
  });

  it('with an Arbitrum One record: dev builds offer it (balances, send, swap); release builds wait for the extension release', async () => {
    const m = await load(true);
    expect(m.selectableRemoteChains('dev')).toContain(42161);
    expect(m.remoteJobChains('dev')).toContain(42161);
    expect(m.networkChoices('dev')).toContain(42161);
    for (const op of ['discover', 'send', 'swap'] as const) expect(m.remoteOffers(42161, op, 'dev')).toBe(true);
    expect(m.remoteOffers(42161, 'vault_deposit', 'dev')).toBe(false);
    expect(m.blockedOnChain('vaults', 42161, 'dev')).toBe('vault_deposit');
    expect(m.blockedOnChain('bridge', 42161, 'dev')).toBe('bridge');
    expect(m.remoteOffers(10, 'discover', 'dev')).toBe(false);
    // Tokens and the swap rule follow Base: ETH, USDC, WETH; swaps only through Omega's swap contract.
    expect(m.tokensFor(42161).map((t) => t.symbol)).toEqual(['ETH', 'USDC', 'WETH']);
    expect(m.omegaOnlySwaps(42161)).toBe(true);
    expect(m.gasCapFor(42161, 30_000_000n)).toBe(30_000_000n);
    expect(m.gasCapFor(42161, 40_000_000n)).toBe(32_000_000n);
    expect(m.gasCapFor(10, 30_000_000n)).toBe(16_777_216n);
    expect(m.networkShort(42161)).toBe('Arbitrum One');
  });
});
