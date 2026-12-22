/**
 * The networks and tokens this facilitator accepts. Only these, allowlisted by address: USDC on Base (8453), USDG on
 * Robinhood Chain (4663), and Circle's native USDC on Arbitrum One (42161), OP Mainnet (10) and Unichain (130). All implement EIP-3009
 * transferWithAuthorization with the `bytes signature` overload (ECDSA for EOAs, ERC-1271 for contract wallets); the
 * USDC contracts on Arbitrum One and OP Mainnet answer name() "USD Coin" and version() "2" (read 2026-12-22), like Base.
 * Arbitrum One, OP Mainnet and Unichain are served only when the operator lists them in X402_CHAINS (default: 8453,4663).
 * Ethereum is not offered: settling a micropayment there costs the facilitator more gas than most payments are worth.
 */
import { getAddress, parseAbi, type Address } from 'viem';

export type ChainId = 8453 | 4663 | 42161 | 10 | 130;

export interface TokenInfo {
  chainId: ChainId;
  address: Address;
  symbol: string;
  decimals: number;
  /** EIP-712 domain of the token (name and version as the contract hashes them). */
  name: string;
  version: string;
}

export interface NetworkInfo {
  chainId: ChainId;
  /** CAIP-2 identifier (x402 version 2). */
  caip2: string;
  /** Network name of x402 version 1. */
  v1Name: string;
  /** Other version 1 names accepted on input. */
  v1Aliases: readonly string[];
  label: string;
  defaultRpcUrl: string;
  token: TokenInfo;
}

export const USDC_BASE: TokenInfo = { chainId: 8453, address: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };
export const USDG_ROBINHOOD: TokenInfo = { chainId: 4663, address: getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'), symbol: 'USDG', decimals: 6, name: 'Global Dollar', version: '1' };

export const USDC_ARBITRUM: TokenInfo = { chainId: 42161, address: getAddress('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };
export const USDC_OPTIMISM: TokenInfo = { chainId: 10, address: getAddress('0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85'), symbol: 'USDC', decimals: 6, name: 'USD Coin', version: '2' };

/** Unichain's native USDC answers name() "USDC" (not "USD Coin"), version() "2" (read 2026-12-22). */
export const USDC_UNICHAIN: TokenInfo = { chainId: 130, address: getAddress('0x078D782b760474a361dDA0AF3839290b0EF57AD6'), symbol: 'USDC', decimals: 6, name: 'USDC', version: '2' };

export const NETWORKS: Readonly<Record<ChainId, NetworkInfo>> = {
  8453: { chainId: 8453, caip2: 'eip155:8453', v1Name: 'base', v1Aliases: ['base', 'base-mainnet', 'eip155:8453'], label: 'Base', defaultRpcUrl: 'https://mainnet.base.org', token: USDC_BASE },
  4663: { chainId: 4663, caip2: 'eip155:4663', v1Name: 'robinhood', v1Aliases: ['robinhood', 'robinhood-chain', 'robinhood-mainnet', 'eip155:4663'], label: 'Robinhood Chain', defaultRpcUrl: 'https://rpc.mainnet.chain.robinhood.com', token: USDG_ROBINHOOD },
  42161: { chainId: 42161, caip2: 'eip155:42161', v1Name: 'arbitrum', v1Aliases: ['arbitrum', 'arbitrum-one', 'arbitrum-mainnet', 'eip155:42161'], label: 'Arbitrum One', defaultRpcUrl: 'https://arb1.arbitrum.io/rpc', token: USDC_ARBITRUM },
  10: { chainId: 10, caip2: 'eip155:10', v1Name: 'optimism', v1Aliases: ['optimism', 'optimism-mainnet', 'op-mainnet', 'eip155:10'], label: 'OP Mainnet', defaultRpcUrl: 'https://mainnet.optimism.io', token: USDC_OPTIMISM },
  130: { chainId: 130, caip2: 'eip155:130', v1Name: 'unichain', v1Aliases: ['unichain', 'unichain-mainnet', 'eip155:130'], label: 'Unichain', defaultRpcUrl: 'https://mainnet.unichain.org', token: USDC_UNICHAIN },
};

export const CHAIN_IDS: readonly ChainId[] = [8453, 4663, 42161, 10, 130];
/** Served when the operator does not choose (X402_CHAINS unset). */
export const DEFAULT_CHAIN_IDS: readonly ChainId[] = [8453, 4663];

/** The chain of an x402 network identifier (version 2: CAIP-2 only; version 1: names, CAIP-2 accepted too). */
export function chainOfNetwork(network: unknown, version: 1 | 2): ChainId | null {
  if (typeof network !== 'string' || network.length > 64) return null;
  const n = network.trim().toLowerCase();
  for (const id of CHAIN_IDS) {
    const info = NETWORKS[id];
    if (n === info.caip2) return id;
    if (version === 1 && info.v1Aliases.includes(n)) return id;
  }
  return null;
}

/** The network identifier to answer with, in the caller's version. */
export const networkName = (chainId: ChainId, version: 1 | 2): string => (version === 2 ? NETWORKS[chainId].caip2 : NETWORKS[chainId].v1Name);

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export const EIP3009_ABI = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export const ERC1271_ABI = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
export const ERC1271_MAGIC = '0x1626ba7e';

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Custom errors of USDG (Paxos) and the revert strings of FiatToken, mapped to x402 reasons. */
export const REVERT_REASONS: Readonly<Record<string, string>> = {
  '0x8baa579f': 'invalid_exact_evm_payload_signature', // InvalidSignature()
  '0x356680b7': 'insufficient_funds', // InsufficientFunds()
};
