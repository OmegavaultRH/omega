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

/** Every verified token Omega knows, across networks. Look up by chainId and address, never by symbol alone. */
export const ALL_TOKENS: readonly Asset[] = [...TOKENS_4663, ...TOKENS_8453];

/** The verified tokens on one network (none for a network Omega does not list). */
export function tokensFor(chainId: number): readonly Asset[] {
  return chainId === 8453 ? TOKENS_8453 : chainId === 4663 ? TOKENS_4663 : [];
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
