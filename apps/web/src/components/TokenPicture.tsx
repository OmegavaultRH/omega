/**
 * Token pictures for the web app, on top of the shared TokenIcon (@omega/tokens/react):
 *  - verified logos ship with the app and load from this site only (/token-logos/…);
 *  - a creator's picture comes only through the Omega server, re-encoded there, and is marked
 *    "from the creator · not verified";
 *  - a token whose name looks like a known token gets a warning sign instead of a picture;
 *  - anything else gets a pattern made from its address.
 * The picture never replaces the contract address: callers keep printing it next to the symbol.
 */
import type { ReactNode } from 'react';
import { getAddress } from 'viem';
import { TokenIcon, TokenLogoTag } from '@omega/tokens/react';
import { ALL_TOKENS } from '../flows/tokens.ts';
import { getReadableChain } from '@omega/chain';

export interface TokenLike {
  chainId: number;
  /** 0x address or 'native'. */
  address: string;
  symbol?: string | null;
  name?: string | null;
}

const REGISTRY = new Set(ALL_TOKENS.map((t) => `${t.chainId}:${String(t.address).toLowerCase()}`));

/** The app's own registry (ETH, WETH, USDG and the official $OMEGA once set) vouches for this exact address. */
export function isTrustedToken(t: Pick<TokenLike, 'chainId' | 'address'>): boolean {
  return REGISTRY.has(`${t.chainId}:${String(t.address).toLowerCase()}`);
}

/** Native ETH is the same asset on every ETH-gas network (Base, Ethereum): it uses the one verified ETH picture. */
const logoChain = (t: TokenLike) => (String(t.address) === 'native' && t.chainId !== 4663 && getReadableChain(t.chainId)?.nativeCurrency.symbol === 'ETH' ? 4663 : t.chainId);

function ref(t: TokenLike, trusted?: boolean) {
  return {
    chainId: logoChain(t),
    address: String(t.address),
    ...(t.symbol != null ? { symbol: t.symbol } : {}),
    ...(t.name != null ? { name: t.name } : {}),
    trusted: trusted ?? isTrustedToken(t),
  };
}

/** The round token picture. */
export function AssetIcon({ asset, size = 28, trusted, className }: { asset: TokenLike; size?: number; trusted?: boolean; className?: string }) {
  return <TokenIcon {...ref(asset, trusted)} size={size} {...(className ? { className } : {})} />;
}

/** "from the creator · not verified" / "looks like X · picture hidden"; nothing for verified logos and patterns. */
export function AssetLogoTag({ asset, trusted }: { asset: TokenLike; trusted?: boolean }) {
  return <TokenLogoTag {...ref(asset, trusted)} className="w-logo-tag" />;
}

/** Inline picture + symbol (tables, receipts, rows). `tag` adds the creator/look-alike words. */
export function TokenChip({ asset, size = 20, tag, trusted, children }: { asset: TokenLike; size?: number; tag?: boolean; trusted?: boolean; children?: ReactNode }) {
  return (
    <span className="w-tokchip">
      <AssetIcon asset={asset} size={size} {...(trusted !== undefined ? { trusted } : {})} />
      <span className="w-tokchip__sym">{children ?? asset.symbol ?? 'Token'}</span>
      {tag ? <AssetLogoTag asset={asset} {...(trusted !== undefined ? { trusted } : {})} /> : null}
    </span>
  );
}

/** Full checksummed address, or "Native asset". Never shortened: names can be copied, addresses cannot. */
export function tokenAddressText(address: string): string {
  if (address === 'native') return 'Native asset';
  try {
    return getAddress(address);
  } catch {
    return address;
  }
}

/** One side of a pair: picture, label, symbol (+ creator/look-alike words) and the full contract address. */
function PairSide({ label, asset, testId }: { label: string; asset: TokenLike; testId?: string }) {
  return (
    <div className="w-pair__side" {...(testId ? { 'data-testid': testId } : {})}>
      <AssetIcon asset={asset} size={36} />
      <div className="w-pair__txt">
        <span className="om-micro">{label}</span>
        <span className="w-pair__sym">
          {asset.symbol ?? 'Token'} <AssetLogoTag asset={asset} />
        </span>
        <span className="w-pair__addr om-data w-hex" title={tokenAddressText(String(asset.address))}>
          {tokenAddressText(String(asset.address))}
        </span>
      </div>
    </div>
  );
}

/** "You pay → You get" with both token pictures and full addresses (swap price and review). */
export function TokenPair({ from, to, fromLabel = 'You pay', toLabel = 'You get', testId }: { from: TokenLike; to: TokenLike; fromLabel?: string; toLabel?: string; testId?: string }) {
  return (
    <div className="w-pair" role="group" aria-label={`Tokens: ${from.symbol ?? 'token'} to ${to.symbol ?? 'token'}`} {...(testId ? { 'data-testid': testId } : {})}>
      <PairSide label={fromLabel} asset={from} />
      <span className="w-pair__arrow" aria-hidden="true">
        →
      </span>
      <PairSide label={toLabel} asset={to} />
    </div>
  );
}
