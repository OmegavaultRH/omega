/**
 * Verified token registry for the swap/asset pickers (source: docs/chain-support-matrix.md v1, evidence D+C).
 * Token pictures: verified logos (@omega/tokens, each checked by contract address) ship with the app and load from
 * this site only. A creator's picture comes only through the Omega server, re-encoded there, and is marked "from the
 * creator · not verified"; look-alike names get a warning sign. The picker always prints the contract address too.
 */
import { AssetSchema, assetId, omegaToken, type Asset } from '@omega/domain';
import { SUPPORT_MATRIX_VERSION } from '@omega/chain';

const SRC = `chain-support-matrix v${SUPPORT_MATRIX_VERSION}`;

export const TOKENS_4663: readonly Asset[] = [
  AssetSchema.parse({ chainId: 4663, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: `${SRC} (native asset)` }),
  AssetSchema.parse({ chainId: 4663, address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: `${SRC} (D+C: SwapRouter02.WETH9)` }),
  AssetSchema.parse({ chainId: 4663, address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', standard: 'erc20', symbol: 'USDG', name: 'USDG', decimals: 6, verification: 'verified', verificationSource: `${SRC} (C: symbol/decimals read on chain)`, flags: { upgradeableProxy: true } }),
  // HoodLock's $LOCK: symbol LOCK and 18 decimals read on chain 2026-12-17; no EIP-1967 implementation slot (not a proxy).
  AssetSchema.parse({ chainId: 4663, address: '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94', standard: 'erc20', symbol: 'LOCK', name: 'HoodLock', decimals: 18, verification: 'verified', verificationSource: `${SRC} (C: symbol/decimals read on chain 2026-12-17; HoodLock's own token, hoodlock.tech)` }),
  // The official $OMEGA, once launched on Pons (packages/domain/src/omegaToken.ts). Absent until then.
  ...omegaAssets(),
];

/**
 * Base mainnet (8453). USDC: Circle's published address (https://developers.circle.com/stablecoins/usdc-contract-addresses)
 * with symbol USDC and 6 decimals read on chain 2026-12-21. WETH: the OP Stack predeploy, symbol WETH and 18 decimals
 * read on chain 2026-12-21. There is no $OMEGA on Base: the only $OMEGA is on Robinhood Chain.
 */
export const TOKENS_8453: readonly Asset[] = [
  AssetSchema.parse({ chainId: 8453, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'Base native asset (docs.base.org)' }),
  AssetSchema.parse({ chainId: 8453, address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', standard: 'erc20', symbol: 'USDC', name: 'USD Coin', decimals: 6, verification: 'verified', verificationSource: "Circle's USDC address list + symbol/decimals read on Base 2026-12-21", flags: { upgradeableProxy: true } }),
  AssetSchema.parse({ chainId: 8453, address: '0x4200000000000000000000000000000000000006', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'OP Stack WETH predeploy; symbol/decimals read on Base 2026-12-21' }),
];

/**
 * Next networks (docs/multichain/next-chains.md), shown read-only in local builds only. USDC: Circle's published native
 * USDC address for each network (https://developers.circle.com/stablecoins/usdc-contract-addresses); WETH: the
 * canonical wrapped Ether of each network (Arbitrum's bridged WETH9, the OP Stack predeploy, WETH9 on Ethereum). Symbol
 * and decimals of each read on chain 2026-12-21 (USDC 6, WETH 18). No $OMEGA on these networks.
 */
const circle = (net: string) => `Circle's USDC address list + symbol/decimals read on ${net} 2026-12-21`;
export const TOKENS_42161: readonly Asset[] = [
  AssetSchema.parse({ chainId: 42161, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'Arbitrum One native asset (docs.arbitrum.io)' }),
  AssetSchema.parse({ chainId: 42161, address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', standard: 'erc20', symbol: 'USDC', name: 'USD Coin', decimals: 6, verification: 'verified', verificationSource: circle('Arbitrum One'), flags: { upgradeableProxy: true } }),
  AssetSchema.parse({ chainId: 42161, address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'Arbitrum WETH (L2GatewayRouter.calculateL2TokenAddress(L1 WETH)); symbol/decimals read on Arbitrum One 2026-12-21', flags: { upgradeableProxy: true } }),
];
export const TOKENS_10: readonly Asset[] = [
  AssetSchema.parse({ chainId: 10, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'OP Mainnet native asset (docs.optimism.io)' }),
  AssetSchema.parse({ chainId: 10, address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', standard: 'erc20', symbol: 'USDC', name: 'USD Coin', decimals: 6, verification: 'verified', verificationSource: circle('OP Mainnet'), flags: { upgradeableProxy: true } }),
  AssetSchema.parse({ chainId: 10, address: '0x4200000000000000000000000000000000000006', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'OP Stack WETH predeploy; symbol/decimals read on OP Mainnet 2026-12-21' }),
];
/** Unichain (130): Circle's native USDC (its EIP-712 name is "USDC") and the OP Stack WETH predeploy, read 2026-12-22. */
export const TOKENS_130: readonly Asset[] = [
  AssetSchema.parse({ chainId: 130, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'Unichain native asset (docs.unichain.org)' }),
  AssetSchema.parse({ chainId: 130, address: '0x078d782b760474a361dda0af3839290b0ef57ad6', standard: 'erc20', symbol: 'USDC', name: 'USD Coin', decimals: 6, verification: 'verified', verificationSource: circle('Unichain'), flags: { upgradeableProxy: true } }),
  AssetSchema.parse({ chainId: 130, address: '0x4200000000000000000000000000000000000006', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'OP Stack WETH predeploy; symbol/decimals read on Unichain 2026-12-22' }),
];
export const TOKENS_1: readonly Asset[] = [
  AssetSchema.parse({ chainId: 1, address: 'native', standard: 'native', symbol: 'ETH', name: 'Ether', decimals: 18, verification: 'verified', verificationSource: 'Ethereum native asset' }),
  AssetSchema.parse({ chainId: 1, address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', standard: 'erc20', symbol: 'USDC', name: 'USD Coin', decimals: 6, verification: 'verified', verificationSource: circle('Ethereum'), flags: { upgradeableProxy: true } }),
  AssetSchema.parse({ chainId: 1, address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', standard: 'erc20', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verification: 'verified', verificationSource: 'WETH9 on Ethereum; symbol/decimals read on Ethereum 2026-12-21' }),
];

/** Every verified token Omega knows, across networks. Look up by chainId and address, never by symbol alone. */
export const ALL_TOKENS: readonly Asset[] = [...TOKENS_4663, ...TOKENS_8453, ...TOKENS_42161, ...TOKENS_10, ...TOKENS_130, ...TOKENS_1];

const BY_CHAIN: Readonly<Record<number, readonly Asset[]>> = { 4663: TOKENS_4663, 8453: TOKENS_8453, 42161: TOKENS_42161, 10: TOKENS_10, 130: TOKENS_130, 1: TOKENS_1 };

/** The verified tokens on one network (none for a network Omega does not list). */
export function tokensFor(chainId: number): readonly Asset[] {
  return BY_CHAIN[chainId] ?? [];
}

function omegaAssets(): Asset[] {
  const t = omegaToken(4663);
  return t ? [AssetSchema.parse({ chainId: 4663, address: t.address, standard: 'erc20', symbol: t.symbol, name: t.name, decimals: t.decimals, verification: 'verified', verificationSource: 'Official $OMEGA (packages/domain/src/omegaToken.ts)' })] : [];
}

export function tokenBySymbol(sym: string, list: readonly Asset[] = TOKENS_4663): Asset | undefined {
  return list.find((t) => t.symbol === sym);
}

export function tokenById(id: string, list: readonly Asset[] = TOKENS_4663): Asset | undefined {
  return list.find((t) => assetId(t) === id);
}

export const toTokenInfo = (a: Asset) => ({ address: a.address as `0x${string}` | 'native', symbol: a.symbol, decimals: a.decimals });
