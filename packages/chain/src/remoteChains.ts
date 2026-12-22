/**
 * Remote chains: the networks where Omega runs the same remote-chain phase as on Base (DeployOmegaBase /
 * DeployOmegaRemote: fee core, Across fee forwarder to Robinhood Chain, OmegaSwapRouter, the vault factory), plus the
 * add-ons on top (privacy pools, agent wallet factories v1 and v2). One record per chain, with the values the clients
 * need to offer a feature there. Every value comes from the chain's deploy config (contracts/deploy/<chain>.config.json)
 * and was read on chain; see docs/multichain/next-chains.md.
 *
 * Nothing here says a feature is live. A client offers a feature on a remote chain only when
 * `remoteFeatureDeployed(chainId, feature)` holds, i.e. when the chain's deployments file
 * (packages/chain/src/deployments.<chainId>.ts, generated from the record the founder downloads from /admin/deploy)
 * holds every contract the feature needs. Until then the chain stays read-only.
 */
import type { Address } from 'viem';
import { omegaDeployment, privacyAddonDeployed } from './deployments.ts';

/** How the chain charges for posting a transaction's data to Ethereum. */
export type RemoteDataFee =
  /** OP Stack: a separate L1 fee, estimated by the GasPriceOracle predeploy (opStack.ts). */
  | 'op_stack'
  /** Arbitrum: the L1 part is already in eth_estimateGas (NodeInterface.gasEstimateL1Component). */
  | 'in_gas'
  /** Ethereum itself: no data fee. */
  | 'none';

/** A stablecoin with EIP-3009 transferWithAuthorization (x402 payments, gasless transfers). */
export interface RemoteStable {
  readonly address: Address;
  readonly symbol: string;
  readonly decimals: number;
  /** EIP-712 domain name and version, read on chain (name() / version()). */
  readonly eip712Name: string;
  readonly eip712Version: string;
}

export interface RemoteChain {
  readonly chainId: number;
  readonly name: string;
  /** Short slug used in config files and URLs: base, arbitrum, optimism, ethereum, unichain. */
  readonly slug: string;
  /** CAIP-2 id. */
  readonly caip2: `eip155:${number}`;
  /** Public RPC (read-only). */
  readonly rpc: string;
  /** Wrapped ETH. */
  readonly weth: Address;
  /** Circle's native USDC, 6 decimals, EIP-3009. */
  readonly usdc: RemoteStable;
  /** Highest gas limit one transaction may carry (EIP-7825 2^24 on OP Stack and Ethereum; about 32M on Arbitrum). */
  readonly txGasCap: bigint;
  readonly dataFee: RemoteDataFee;
  /** Vault factory kind: `staged` (two transactions, deployments key vaultFactoryStaged) or `single` (one, vaultFactory). */
  readonly vaultFactory: 'staged' | 'single';
  /** Across SpokePool on this chain (fees are bridged to the Robinhood Chain payments sink through it). */
  readonly acrossSpokePool: Address;
  /** The chain has ArbSys and the canonical Arbitrum gateway: shielded bridge-out works. */
  readonly shieldedBridgeOut: boolean;
  /** Deploy config of the remote-chain core. */
  readonly config: string;
  /** Deploy config of the privacy add-on. */
  readonly privacyConfig: string;
}

const usdc = (address: Address, eip712Name = 'USD Coin'): RemoteStable => ({ address, symbol: 'USDC', decimals: 6, eip712Name, eip712Version: '2' });

/** Base, Arbitrum One, OP Mainnet, Ethereum and Unichain. Read on chain 2026-12-22 (USDC name()/version(), Uniswap WETH9()). */
export const REMOTE_CHAINS: readonly RemoteChain[] = [
  {
    chainId: 8453,
    name: 'Base',
    slug: 'base',
    caip2: 'eip155:8453',
    rpc: 'https://mainnet.base.org',
    weth: '0x4200000000000000000000000000000000000006',
    usdc: usdc('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    txGasCap: 16_777_216n,
    dataFee: 'op_stack',
    vaultFactory: 'staged',
    acrossSpokePool: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
    shieldedBridgeOut: false,
    config: 'contracts/deploy/base.config.json',
    privacyConfig: 'contracts/deploy/privacy.base.config.json',
  },
  {
    chainId: 42161,
    name: 'Arbitrum One',
    slug: 'arbitrum',
    caip2: 'eip155:42161',
    rpc: 'https://arb1.arbitrum.io/rpc',
    weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    usdc: usdc('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'),
    txGasCap: 32_000_000n,
    dataFee: 'in_gas',
    vaultFactory: 'single',
    acrossSpokePool: '0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A',
    shieldedBridgeOut: true,
    config: 'contracts/deploy/arbitrum.config.json',
    privacyConfig: 'contracts/deploy/privacy.arbitrum.config.json',
  },
  {
    chainId: 10,
    name: 'OP Mainnet',
    slug: 'optimism',
    caip2: 'eip155:10',
    rpc: 'https://mainnet.optimism.io',
    weth: '0x4200000000000000000000000000000000000006',
    usdc: usdc('0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85'),
    txGasCap: 16_777_216n,
    dataFee: 'op_stack',
    vaultFactory: 'staged',
    acrossSpokePool: '0x6f26Bf09B1C792e3228e5467807a900A503c0281',
    shieldedBridgeOut: false,
    config: 'contracts/deploy/optimism.config.json',
    privacyConfig: 'contracts/deploy/privacy.optimism.config.json',
  },
  {
    chainId: 1,
    name: 'Ethereum',
    slug: 'ethereum',
    caip2: 'eip155:1',
    rpc: 'https://ethereum-rpc.publicnode.com',
    weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    usdc: usdc('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'),
    txGasCap: 16_777_216n,
    dataFee: 'none',
    vaultFactory: 'staged',
    acrossSpokePool: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
    shieldedBridgeOut: false,
    config: 'contracts/deploy/ethereum-core.config.json',
    privacyConfig: 'contracts/deploy/privacy.ethereum.config.json',
  },
  {
    chainId: 130,
    name: 'Unichain',
    slug: 'unichain',
    caip2: 'eip155:130',
    rpc: 'https://mainnet.unichain.org',
    weth: '0x4200000000000000000000000000000000000006',
    // Circle's native USDC on Unichain: EIP-712 name() is "USDC" (not "USD Coin"), version() "2".
    usdc: usdc('0x078D782b760474a361dDA0AF3839290b0EF57AD6', 'USDC'),
    txGasCap: 16_777_216n,
    dataFee: 'op_stack',
    vaultFactory: 'staged',
    acrossSpokePool: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
    shieldedBridgeOut: false,
    config: 'contracts/deploy/unichain.config.json',
    privacyConfig: 'contracts/deploy/privacy.unichain.config.json',
  },
];

export function remoteChain(chainId: number): RemoteChain | undefined {
  return REMOTE_CHAINS.find((c) => c.chainId === chainId);
}

/** Features a remote chain can offer once their contracts are in its deployments file. */
export type RemoteFeature = 'swap' | 'vaults' | 'privacy' | 'agentWallets' | 'agentWalletsV2' | 'fees';

/** The deployments-file keys each feature needs on a remote chain (every one must be a deployed address). */
export function remoteFeatureKeys(chainId: number, feature: RemoteFeature): readonly string[] {
  const c = remoteChain(chainId);
  if (!c) return [];
  switch (feature) {
    case 'fees':
      return ['feeConfig', 'feeCollector', 'feeForwarder', 'paymentsFeeSink'];
    case 'swap':
      return ['swapRouter', 'feeConfig', 'paymentsFeeSink'];
    case 'vaults':
      return [c.vaultFactory === 'single' ? 'vaultFactory' : 'vaultFactoryStaged', 'mldsaVerifier', 'feeConfig'];
    case 'privacy':
      return ['privacyPoolRegistry'];
    case 'agentWallets':
      return ['agentWalletFactory'];
    case 'agentWalletsV2':
      return ['agentWalletFactoryV2'];
  }
}

/**
 * The feature's contracts are in the chain's deployments file. False for an unknown chain, and for every feature on a
 * chain whose deployments file is still null (Arbitrum One and OP Mainnet until the founder deploys there).
 */
export function remoteFeatureDeployed(chainId: number, feature: RemoteFeature): boolean {
  if (!remoteChain(chainId)) return false;
  if (feature === 'privacy') return privacyAddonDeployed(chainId);
  const keys = remoteFeatureKeys(chainId, feature);
  return keys.length > 0 && keys.every((k) => !!omegaDeployment(chainId, k));
}

/** Remote chains where a feature's contracts are deployed. */
export function remoteChainsWith(feature: RemoteFeature): readonly RemoteChain[] {
  return REMOTE_CHAINS.filter((c) => remoteFeatureDeployed(c.chainId, feature));
}
