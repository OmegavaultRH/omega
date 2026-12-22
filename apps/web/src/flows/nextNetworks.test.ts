/**
 * The next networks (Arbitrum One, OP Mainnet, Unichain, Ethereum) in the web app. With today's deployment records
 * (none for these networks) production offers nothing new; with a deployment record for Arbitrum One (mocked here:
 * the core, the swap router, the one-transaction vault factory, the privacy add-on and an agent wallet factory), each
 * gate opens for that network only.
 */
import { describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';

const flags = vi.hoisted(() => ({ arbitrum: false }));
// A deployments record for Arbitrum One with the same contract set a real DeployOmegaRemote + privacy + agent wallet
// run writes (Arbitrum: OmegaVaultFactory under the key vaultFactory). Addresses are placeholders, never on chain.
const ARB = vi.hoisted(() => {
  const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  return {
    format: 'omega-deployments/1',
    chainId: 42161,
    deployer: '0x9E698A48C9A6009559E235271683990D40F4aB75',
    planHash: `0x${'11'.repeat(32)}`,
    configSha256: `0x${'22'.repeat(32)}`,
    deployedAt: '2026-12-22T00:00:00.000Z',
    contracts: {
      assetRegistry: a(0xa1),
      feeCollector: a(0xa2),
      feeConfig: a(0xa3),
      feeForwarder: a(0xa4),
      mldsaVerifier: a(0xa5),
      paymentsFeeSink: a(0xa6),
      privacyFeeSink: a(0xa7),
      swapFeeAdapter: a(0xa8),
      swapRouter: a(0xa9),
      vaultFactory: a(0xaa),
      privacyPoolRegistry: a(0xab),
      privacyPoolEth: a(0xac),
      privacyPoolUsdc: a(0xad),
      agentWalletFactoryV2: a(0xae),
    },
    transactions: [],
  };
});

// A getter: the mocked module is created once; each test re-imports the modules that read it (vi.resetModules).
vi.mock('../../../../packages/chain/src/deployments.42161.ts', () => ({
  get DEPLOYMENTS_42161() {
    return flags.arbitrum ? ARB : null;
  },
}));

const CREATE_VAULT = parseAbi(['function createVault(((bytes pubkey, bytes signature) device, (bytes pubkey, bytes signature) recovery, bytes32 challengeHash, uint64 recoveryDelay, bytes32 userSalt) p) returns (address vault)']);
const createVaultData = encodeFunctionData({ abi: CREATE_VAULT, functionName: 'createVault', args: [{ device: { pubkey: '0x01', signature: '0x02' }, recovery: { pubkey: '0x03', signature: '0x04' }, challengeHash: `0x${'00'.repeat(32)}`, recoveryDelay: 0n, userSalt: `0x${'00'.repeat(32)}` }] });

async function load(arbitrum: boolean) {
  flags.arbitrum = arbitrum;
  vi.resetModules();
  const gate = await import('./writeGate.ts');
  const mc = await import('./multichain.ts');
  const any = await import('./anyToken.ts');
  const chain = await import('@omega/chain');
  return { ...gate, ...mc, ...any, chain };
}

const NEXT = [42161, 10, 130, 1];
const wallet = (chainId: number) => ({ connected: true, chainId });

describe('next networks before their deployment records exist', () => {
  it('production offers Robinhood Chain and Base only; no swap, vault, privacy, agent or handoff gate opens on a next network', async () => {
    const m = await load(false);
    expect(m.webNetworks('production').map((n) => n.chainId)).toEqual([4663, 8453]);
    for (const id of NEXT) {
      expect(m.remoteVaultsOpen(id, 'production')).toBe(false);
      expect(m.remoteVaultsOpen(id, 'local')).toBe(false);
      expect(m.remotePrivacyOffered(id, 'local')).toBe(false);
      expect(m.remoteHandoffOffered(id, 'local')).toBe(false);
      expect(m.agentWalletsOpen(id)).toBe(false);
      expect(m.pinnedVenues(id)).toEqual([]);
      expect(m.evaluateWrite({ kind: 'swap', environment: 'mainnet', txChainId: id, wallet: wallet(id), liveAck: true })).toMatchObject({ allowed: false, block: 'not_deployed' });
      expect(m.evaluateWrite({ kind: 'privacy', environment: 'mainnet', txChainId: id, wallet: wallet(id), liveAck: true })).toMatchObject({ allowed: false, block: 'not_deployed' });
      expect(m.evaluateWrite({ kind: 'vault_create', environment: 'mainnet', txChainId: id, wallet: wallet(id), liveAck: true, tx: { to: '0x00000000000000000000000000000000000000aa', data: createVaultData, value: 0n, gas: 22_000_000n } })).toMatchObject({ allowed: false, block: 'not_deployed' });
      expect(m.evaluateWrite({ kind: 'agent_wallet', environment: 'mainnet', txChainId: id, wallet: wallet(id), liveAck: true })).toMatchObject({ allowed: false });
    }
    // Sends need no Omega contract: local builds (this test build) may send on a next network; production never shows it.
    expect(m.webCellUsable(42161, 'send', 'local')).toBe(true);
    expect(m.webCellUsable(42161, 'send', 'production')).toBe(false);
  });
});

describe('next networks once a deployment record exists (Arbitrum One, mocked)', () => {
  it('Arbitrum One is offered in production; the other next networks are not', async () => {
    const m = await load(true);
    expect(m.chain.remoteFeatureDeployed(42161, 'swap')).toBe(true);
    expect(m.webNetworks('production').map((n) => n.chainId)).toEqual([4663, 8453, 42161]);
    expect(m.webCellUsable(42161, 'send', 'production')).toBe(true);
    for (const id of [10, 130, 1]) expect(m.remoteVaultsOpen(id, 'production')).toBe(false);
  });

  it('swaps: through Omega’s swap contract only, in the Mainnet environment, with the pinned Arbitrum venues', async () => {
    const m = await load(true);
    expect(m.evaluateWrite({ kind: 'swap', environment: 'mainnet', txChainId: 42161, wallet: wallet(42161), liveAck: true })).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(m.evaluateWrite({ kind: 'swap', environment: 'testnet', txChainId: 42161, wallet: wallet(42161), liveAck: true })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(m.pinnedVenues(42161)).toEqual(['0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', '0x360e68faccca8ca495c1b759fd9eee466db9fb32', '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9']);
    expect(m.universalAdapter(42161)).toBe(ARB.contracts.swapRouter);
  });

  it('vaults: createVault in one transaction on the single factory, below Arbitrum’s cap; staged steps refused', async () => {
    const m = await load(true);
    const factory = ARB.contracts.vaultFactory;
    expect(m.remoteVaultsOpen(42161, 'production')).toBe(true);
    expect(m.nextVaultFactory(42161)).toBe(factory);
    const gated = m.withVaultGas('vault_create', { chainId: 42161, to: factory, data: createVaultData, value: 0n });
    expect(gated.gas).toBe(m.SINGLE_CREATE_GAS);
    const ctx = (tx: { to: string; data: `0x${string}`; value: bigint; gas?: bigint }) => m.evaluateWrite({ kind: 'vault_create', environment: 'mainnet', txChainId: 42161, wallet: wallet(42161), liveAck: true, tx });
    expect(ctx({ to: factory, data: createVaultData, value: 0n, gas: gated.gas! })).toMatchObject({ allowed: true });
    expect(ctx({ to: factory, data: createVaultData, value: 0n, gas: 33_000_000n })).toMatchObject({ allowed: false });
    expect(ctx({ to: factory, data: createVaultData, value: 1n, gas: gated.gas! })).toMatchObject({ allowed: false });
    expect(ctx({ to: factory, data: `${m.chain.SUBMIT_PROOF_SELECTOR}00` as `0x${string}`, value: 0n, gas: 9_000_000n })).toMatchObject({ allowed: false });
    expect(ctx({ to: factory, data: createVaultData, value: 0n })).toMatchObject({ allowed: false });
  });

  it('privacy: deployed pools open in local builds, and in production only with the Arbitrum relayer', async () => {
    const m = await load(true);
    expect(m.chain.privacyAddonDeployed(42161)).toBe(true);
    expect(m.remotePrivacyOffered(42161, 'local')).toBe(true);
    // No VITE_PRIVACY_RELAYER_URL_42161 in this build: production does not offer them.
    expect(m.remotePrivacyOffered(42161, 'production')).toBe(false);
    const cell = m.webCell(m.VIEW_NETWORK.arbitrum, 'private_spend');
    expect(cell.liveWhen).toBe('privacy_relayer_42161');
  });

  it('agent wallets: open where a factory is deployed; createWallet on it with a gas limit', async () => {
    const m = await load(true);
    expect(m.agentWalletsOpen(42161)).toBe(true);
    expect(m.agentWalletsOpen(10)).toBe(false);
    const factory = ARB.contracts.agentWalletFactoryV2;
    expect(m.agentWalletTxRule({ to: factory, data: m.chain.AGENT_CREATE_WALLET_V2_SELECTOR as `0x${string}`, value: 0n, gas: 500_000n }, 42161, undefined)).toMatchObject({ ok: true, fn: 'createWalletV2' });
    expect(m.agentWalletTxRule({ to: factory, data: m.chain.AGENT_CREATE_WALLET_V2_SELECTOR as `0x${string}`, value: 0n }, 42161, undefined)).toMatchObject({ ok: false });
  });
});
