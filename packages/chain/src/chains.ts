/**
 * Chain registry with a versioned support matrix (mirrors docs/chain-support-matrix.md v1).
 * Evidence: D = official docs, C = verified by us with read-only RPC calls.
 * A chain listed here is not "supported by Omega" for any write until its status says so.
 */
import { defineChain, type Chain } from 'viem';

export const SUPPORT_MATRIX_VERSION = '1.0.0' as const;
export const SUPPORT_MATRIX_DATE = '2026-12-14' as const;

export type OmegaChainStatus =
  /** Reads allowed; no Omega-initiated writes. */
  | 'read_only'
  /** Writes allowed only after explicit founder approval. */
  | 'write_after_approval'
  /** Local development chain. */
  | 'local';

export type FinalityModel =
  | {
      kind: 'arbitrum_orbit';
      /** Sequencer soft confirmation; can in rare cases be reorged if the sequencer misbehaves. */
      soft: 'sequencer';
      /** `finalized` block tag reflects parent-chain finality of the posted batch (verified via RPC). */
      finalizedTag: true;
      safeTag: true;
      /** Exits to the parent chain need the challenge window. */
      parentChainWithdrawalDelaySeconds: number;
    }
  | { kind: 'instant'; finalizedTag: boolean; safeTag: boolean }
  /** OP Stack: sequencer soft-confirm, `finalized` once the batch is final on Ethereum (about 15-20 min). */
  | { kind: 'op_stack'; soft: 'sequencer'; finalizedTag: true; safeTag: true };

export interface ChainCapabilities {
  eip1559: boolean;
  stylus: { enabled: boolean; version?: number };
  arbOsVersion?: number;
  /** Debug/trace APIs are NOT assumed; simulation is eth_call + estimateGas only. */
  traceApi: false;
  /** No ERC-4337 bundler/paymaster is assumed to exist. */
  accountAbstraction: false;
  multicall3?: `0x${string}`;
}

export interface OmegaChain {
  id: number;
  name: string;
  shortName: string;
  testnet: boolean;
  status: OmegaChainStatus;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  rpcUrls: readonly string[];
  explorer?: { name: string; url: string; kind: 'blockscout' | 'etherscan' };
  finality: FinalityModel;
  capabilities: ChainCapabilities;
  contracts: Readonly<Record<string, { address: `0x${string}`; evidence: 'D' | 'C' | 'D+C' }>>;
  evidence: readonly string[];
}

export const ROBINHOOD_MAINNET: OmegaChain = {
  id: 4663,
  name: 'Robinhood Chain',
  shortName: 'robinhood',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://rpc.mainnet.chain.robinhood.com'],
  explorer: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com', kind: 'blockscout' },
  finality: { kind: 'arbitrum_orbit', soft: 'sequencer', finalizedTag: true, safeTag: true, parentChainWithdrawalDelaySeconds: 7 * 24 * 3600 },
  capabilities: { eip1559: true, stylus: { enabled: true, version: 3 }, arbOsVersion: 116, traceApi: false, accountAbstraction: false },
  contracts: {
    hoodlockLocker: { address: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', evidence: 'C' },
    weth: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', evidence: 'D+C' },
    usdg: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', evidence: 'C' },
    permit2: { address: '0x000000000022d473030f116ddee9f6b43ac78ba3', evidence: 'D+C' },
    uniswapV3Factory: { address: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa', evidence: 'D+C' },
    uniswapV3QuoterV2: { address: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7', evidence: 'D+C' },
    swapRouter02: { address: '0xcaf681a66d020601342297493863e78c959e5cb2', evidence: 'D+C' },
    // factory() == uniswapV3Factory and WETH9() == weth, read on 4663 and on a local fork (2026-12-14)
    uniswapV3PositionManager: { address: '0x73991a25c818bf1f1128deaab1492d45638de0d3', evidence: 'D+C' },
    universalRouter: { address: '0x8876789976decbfcbbbe364623c63652db8c0904', evidence: 'D+C' },
    l2GatewayRouter: { address: '0x1e324b9316138ca9a73f960213621ad1aaf01b89', evidence: 'D' },
    l2Multicall: { address: '0x2cac2d899ecc914d704feaae33ac1bf36277dad1', evidence: 'D' },
    arbSys: { address: '0x0000000000000000000000000000000000000064', evidence: 'D+C' },
    arbWasm: { address: '0x0000000000000000000000000000000000000071', evidence: 'D+C' },
    erc5564Announcer: { address: '0x55649e01b5df198d18d95b5cc5051630cfd45564', evidence: 'C' },
    erc6538Registry: { address: '0x6538e6bf4b0ebd30a8ea093027ac2422ce5d6538', evidence: 'C' },
  },
  evidence: ['eth_chainId=0x1237', "eth_getBlockByNumber('finalized') returns a block ~20 min behind latest (2026-12-14)", 'arbOSVersion()=116', 'stylusVersion()=3'],
};

export const ROBINHOOD_TESTNET: OmegaChain = {
  id: 46630,
  name: 'Robinhood Chain Testnet',
  shortName: 'robinhood-testnet',
  testnet: true,
  status: 'write_after_approval',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://rpc.testnet.chain.robinhood.com'],
  explorer: { name: 'Explorer', url: 'https://explorer.testnet.chain.robinhood.com', kind: 'blockscout' },
  finality: { kind: 'arbitrum_orbit', soft: 'sequencer', finalizedTag: true, safeTag: true, parentChainWithdrawalDelaySeconds: 7 * 24 * 3600 },
  capabilities: { eip1559: true, stylus: { enabled: true, version: 3 }, traceApi: false, accountAbstraction: false },
  contracts: {
    erc5564Announcer: { address: '0x55649e01b5df198d18d95b5cc5051630cfd45564', evidence: 'C' },
    erc6538Registry: { address: '0x6538e6bf4b0ebd30a8ea093027ac2422ce5d6538', evidence: 'C' },
  },
  evidence: ['eth_chainId=0xb626', 'stylusVersion()=3'],
};

export const LOCAL_ANVIL: OmegaChain = {
  id: 31337,
  name: 'Local Anvil',
  shortName: 'anvil',
  testnet: true,
  status: 'local',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['http://127.0.0.1:8545'],
  finality: { kind: 'instant', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['local'],
};

export const CHAINS: readonly OmegaChain[] = [ROBINHOOD_MAINNET, ROBINHOOD_TESTNET, LOCAL_ANVIL];

/**
 * Parent (settlement) chains of the Robinhood Chain rollups. They are NOT part of the Omega support matrix
 * (`getChain`/`checkNetwork` do not return them): Omega only reads them and asks the user's own wallet to sign
 * canonical-bridge calls on them (deposit, approve for deposit, withdrawal claim). See canonicalBridge.ts.
 */
export const ETHEREUM_MAINNET: OmegaChain = {
  id: 1,
  name: 'Ethereum',
  shortName: 'ethereum',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://ethereum-rpc.publicnode.com'],
  explorer: { name: 'Etherscan', url: 'https://etherscan.io', kind: 'etherscan' },
  finality: { kind: 'instant', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0x1 on https://ethereum-rpc.publicnode.com (2026-12-14)'],
};

export const ETHEREUM_SEPOLIA: OmegaChain = {
  id: 11155111,
  name: 'Sepolia',
  shortName: 'sepolia',
  testnet: true,
  status: 'read_only',
  nativeCurrency: { name: 'Sepolia Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'],
  explorer: { name: 'Etherscan', url: 'https://sepolia.etherscan.io', kind: 'etherscan' },
  finality: { kind: 'instant', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0xaa36a7 on https://ethereum-sepolia-rpc.publicnode.com (2026-12-14)'],
};

export const PARENT_CHAINS: readonly OmegaChain[] = [ETHEREUM_MAINNET, ETHEREUM_SEPOLIA];

/**
 * Base mainnet, viewed in the wallet (balances, receive, send preview). Not part of the Omega support matrix: no Omega
 * contracts, no Omega-initiated writes (`getChain`/`checkNetwork` do not return it). Which views are offered is decided
 * by the capability matrix in @omega/domain (networks.ts).
 * Sources (2026-12-20): https://docs.base.org/base-chain/quickstart/connecting-to-base (RPC, chain id 8453, explorer;
 * "the public RPC endpoints are free, rate limited, and best effort. They are not suitable for production apps").
 */
export const BASE_MAINNET: OmegaChain = {
  id: 8453,
  name: 'Base',
  shortName: 'base',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://mainnet.base.org'],
  explorer: { name: 'Basescan', url: 'https://basescan.org', kind: 'etherscan' },
  finality: { kind: 'op_stack', soft: 'sequencer', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0x2105 on https://mainnet.base.org (2026-12-20)', "eth_getBlockByNumber('finalized') about 16 min behind latest (2026-12-20)"],
};

/**
 * Arbitrum One, viewed in the wallet in local builds only (docs/multichain/next-chains.md). Not part of the Omega support
 * matrix and no Omega contracts yet: the deployment is prepared (contracts/deploy/arbitrum.config.json), not signed.
 * Finality: the Arbitrum rollup model (sequencer soft confirmation, `finalized` once the batch is final on Ethereum,
 * exits to Ethereum after the challenge period), the same model as Robinhood Chain.
 * Sources (2026-12-21): https://docs.arbitrum.io/build-decentralized-apps/reference/node-providers (public RPC, chain id
 * 42161), https://arbiscan.io.
 */
export const ARBITRUM_ONE: OmegaChain = {
  id: 42161,
  name: 'Arbitrum One',
  shortName: 'arbitrum',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://arb1.arbitrum.io/rpc'],
  explorer: { name: 'Arbiscan', url: 'https://arbiscan.io', kind: 'etherscan' },
  finality: { kind: 'arbitrum_orbit', soft: 'sequencer', finalizedTag: true, safeTag: true, parentChainWithdrawalDelaySeconds: 7 * 24 * 3600 },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0xa4b1 on https://arb1.arbitrum.io/rpc (2026-12-21)', "eth_getBlockByNumber('finalized') about 16 min behind latest (2026-12-21)", 'ArbSys(0x64).arbChainID() = 42161 (2026-12-21)'],
};

/**
 * OP Mainnet, viewed in the wallet in local builds only (docs/multichain/next-chains.md). Not part of the Omega support
 * matrix and no Omega contracts yet: the deployment is prepared (contracts/deploy/optimism.config.json), not signed.
 * Sources (2026-12-21): https://docs.optimism.io/superchain/networks (public RPC, chain id 10, explorer).
 */
export const OP_MAINNET: OmegaChain = {
  id: 10,
  name: 'OP Mainnet',
  shortName: 'optimism',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://mainnet.optimism.io'],
  explorer: { name: 'Optimistic Etherscan', url: 'https://optimistic.etherscan.io', kind: 'etherscan' },
  finality: { kind: 'op_stack', soft: 'sequencer', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0xa on https://mainnet.optimism.io (2026-12-21)', "eth_getBlockByNumber('finalized') about 19 min behind latest (2026-12-21)"],
};

/**
 * Unichain (OP Stack), prepared like OP Mainnet (contracts/deploy/unichain.config.json, docs/multichain/next-chains.md).
 * No Omega contracts yet. Sources (2026-12-22): https://docs.unichain.org (public RPC, chain id 130), https://uniscan.xyz.
 */
export const UNICHAIN: OmegaChain = {
  id: 130,
  name: 'Unichain',
  shortName: 'unichain',
  testnet: false,
  status: 'read_only',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://mainnet.unichain.org'],
  explorer: { name: 'Uniscan', url: 'https://uniscan.xyz', kind: 'etherscan' },
  finality: { kind: 'op_stack', soft: 'sequencer', finalizedTag: true, safeTag: true },
  capabilities: { eip1559: true, stylus: { enabled: false }, traceApi: false, accountAbstraction: false },
  contracts: {},
  evidence: ['eth_chainId=0x82 on https://mainnet.unichain.org (2026-12-22)', 'GasPriceOracle 0x4200…000F and WETH 0x4200…0006 predeploys present (2026-12-22)', 'eth_estimateGas refuses more than 16,777,216 gas per transaction (2026-12-22)'],
};

/**
 * Networks shown in the wallet that are neither in the support matrix nor parent chains. Read-only. Ethereum is a
 * parent chain (PARENT_CHAINS) and readable through getReadableChain as well. Which views a build offers is decided by
 * the capability matrix in @omega/domain (networks.ts): Arbitrum One and OP Mainnet only in local builds.
 */
export const WALLET_VIEW_CHAINS: readonly OmegaChain[] = [BASE_MAINNET, ARBITRUM_ONE, OP_MAINNET, UNICHAIN];

/** Parent chain by id (Ethereum / Sepolia). Never part of the support matrix. */
export function getParentChain(id: number): OmegaChain | undefined {
  return PARENT_CHAINS.find((c) => c.id === id);
}

/** A chain Omega may READ: the support matrix, the parent chains of the canonical bridge and wallet-view chains (Base). */
export function getReadableChain(id: number): OmegaChain | undefined {
  return getChain(id) ?? getParentChain(id) ?? WALLET_VIEW_CHAINS.find((c) => c.id === id);
}

export function getChain(id: number): OmegaChain | undefined {
  return CHAINS.find((c) => c.id === id);
}

export class UnsupportedNetworkError extends Error {
  readonly chainId: number;
  constructor(chainId: number, why = 'not in the Omega support matrix') {
    super(`chain ${chainId} is ${why}`);
    this.name = 'UnsupportedNetworkError';
    this.chainId = chainId;
  }
}

export function requireChain(id: number): OmegaChain {
  const c = getChain(id);
  if (!c) throw new UnsupportedNetworkError(id);
  return c;
}

export type ChainUse = 'read' | 'write';

/** Detect whether an action is permitted on a chain. Writes are never permitted on read_only chains. */
export function checkNetwork(chainId: number, use: ChainUse, opts: { writeApproved?: boolean } = {}):
  | { ok: true; chain: OmegaChain }
  | { ok: false; reason: 'unknown_chain' | 'read_only' | 'write_not_approved'; chainId: number } {
  const chain = getChain(chainId);
  if (!chain) return { ok: false, reason: 'unknown_chain', chainId };
  if (use === 'read') return { ok: true, chain };
  if (chain.status === 'read_only') return { ok: false, reason: 'read_only', chainId };
  if (chain.status === 'write_after_approval' && !opts.writeApproved) return { ok: false, reason: 'write_not_approved', chainId };
  return { ok: true, chain };
}

export function toViemChain(c: OmegaChain): Chain {
  return defineChain({
    id: c.id,
    name: c.name,
    nativeCurrency: c.nativeCurrency,
    rpcUrls: { default: { http: [...c.rpcUrls] } },
    ...(c.explorer ? { blockExplorers: { default: { name: c.explorer.name, url: c.explorer.url } } } : {}),
    testnet: c.testnet,
  });
}

// ---- explorer links ----
export function explorerTxUrl(chainId: number, hash: string): string | undefined {
  const c = getReadableChain(chainId);
  if (!c?.explorer || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return undefined;
  return `${c.explorer.url}/tx/${hash}`;
}
export function explorerAddressUrl(chainId: number, address: string): string | undefined {
  const c = getReadableChain(chainId);
  if (!c?.explorer || !/^0x[0-9a-fA-F]{40}$/.test(address)) return undefined;
  return `${c.explorer.url}/address/${address}`;
}
export function explorerBlockUrl(chainId: number, block: bigint): string | undefined {
  const c = getReadableChain(chainId);
  if (!c?.explorer || block < 0n) return undefined;
  return `${c.explorer.url}/block/${block.toString(10)}`;
}
export function explorerTokenUrl(chainId: number, token: string): string | undefined {
  const c = getReadableChain(chainId);
  if (!c?.explorer || !/^0x[0-9a-fA-F]{40}$/.test(token)) return undefined;
  return `${c.explorer.url}/token/${token}`;
}
