/** One token whose logo is verified and shipped inside the apps. Identity is (chainId, address); never the symbol. */
export interface VerifiedToken {
  chainId: number;
  /** Lower-case 0x address, or 'native' for the chain's gas token. */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  kind: 'native' | 'crypto' | 'stock';
  /** File name under packages/tokens/logos/ (and under /token-logos/ in each app), content-addressed. */
  file: string;
  /** sha256 of the stored 128×128 PNG. */
  sha256: string;
  bytes: number;
  /** 64-bit dHash of the stored PNG (anti-impersonation, see phash.ts). */
  dhash: string;
  /** dHash of the logo flattened on black. */
  dhashDark: string;
  source: { url: string; finalUrl?: string; via: string; publisher: string; originalSha256: string; originalFormat: string; originalSize: string };
  license: string;
  checkedOnChain: { chainId: number; block: string; date: string; symbol?: string; name?: string | null; codeBytes?: number };
}
