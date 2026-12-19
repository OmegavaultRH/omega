/**
 * $OMEGA in the extension: thin glue over the shared helpers in packages/domain/src/omegaToken.ts (the same ones the
 * web app uses). Identity is the address: the official token is recognised only by OMEGA_TOKEN, and any other token
 * whose name or symbol reads as OMEGA gets the shared scam warning. Pure, unit-tested in src/test/omegaToken.test.ts.
 */
import { explorerAddressUrl } from '@omega/chain';
import { isOfficialOmega, omegaLookalike, omegaScamWarning, omegaToken, type OmegaTokenInfo } from '@omega/domain';

/** The official $OMEGA on this chain, or null (not launched there). */
export function officialOmega(chainId: number): OmegaTokenInfo | null {
  return omegaToken(chainId);
}

/** True only for the official $OMEGA address on this chain. */
export function isOmega(chainId: number, address: string): boolean {
  return address !== 'native' && isOfficialOmega(chainId, address);
}

/**
 * A token that presents itself as $OMEGA but is not the official address: 'symbol' (calls itself OMEGA, ΩMEGA, 0MEGA,
 * OMEGA2…) or 'name' (only the name contains OMEGA). Null for the official token, the native asset and everything else.
 */
export function omegaCopyOf(chainId: number, address: string, name: string | undefined, symbol: string | undefined): 'symbol' | 'name' | null {
  if (address === 'native' || isOmega(chainId, address)) return null;
  return omegaLookalike(name ?? '', symbol ?? '');
}

/** The shared scam warning for a copy, or null when the token does not pretend to be $OMEGA. */
export function omegaCopyWarning(chainId: number, address: string, name: string | undefined, symbol: string | undefined): string | null {
  return omegaCopyOf(chainId, address, name, symbol) ? omegaScamWarning() : null;
}

/** Where to view the official $OMEGA on the chain explorer, or null. */
export function omegaExplorerUrl(chainId: number): string | null {
  const t = officialOmega(chainId);
  return t ? (explorerAddressUrl(chainId, t.address) ?? null) : null;
}

/** Subtitle of a balance row: the official $OMEGA says so; every other token keeps its name. */
export function balanceSubtitle(chainId: number, address: string, name: string): string {
  return isOmega(chainId, address) ? `Official $OMEGA · ${address.slice(0, 6)}…${address.slice(-4)}` : name;
}
