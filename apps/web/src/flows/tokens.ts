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
