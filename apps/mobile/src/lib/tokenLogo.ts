/**
 * Which picture a token gets on the phone. Same rules as the website and the extension (@omega/tokens policy):
 *
 *  verified  → a logo that ships inside the app (packages/tokens/logos, bundled by Metro). Chosen by address only.
 *  creator   → the creator's picture, only through the Omega server (which re-encodes it to a small PNG and refuses
 *              copies of verified logos), shown with an amber mark and the words "from the creator · not verified".
 *  lookalike → a warning sign. The creator's picture is never shown for a token whose name or symbol copies another.
 *  identicon → a pattern generated from the address.
 * The address is always shown next to the token by the screens; the picture never replaces it.
 *
 * No React here, so the rules are tested in test/tokenLogo.test.ts.
 */
import { isKnownToken } from '@omega/chain';
import { CreatorLogoClient, CREATOR_LOGO_CHAINS, type CreatorLogo } from '@omega/tokens/client';
import { VERIFIED_TOKENS, type VerifiedToken } from '@omega/tokens/list';
import { CREATOR_MARK_TEXT, planTokenLogo, type TokenRef } from '@omega/tokens/policy';
import { API_BASE } from '../chain/reads';

export { CREATOR_MARK_TEXT };

/** Plain-language explanation shown under token lists. */
export const TOKEN_LOGO_NOTE = 'Checked logos ship with the app. Other pictures come from the token creator through the Omega server and are marked "from the creator · not verified". Copycat names get a warning sign. Always check the address.';

export interface TokenLogoRef extends TokenRef {
  /** The app's own registry vouches for this exact address (never treated as a lookalike). Default: isKnownToken. */
  trusted?: boolean;
}

export type TokenVisual =
  | { kind: 'verified'; file: string; token: VerifiedToken }
  | { kind: 'creator'; uri: string }
  | { kind: 'lookalike'; resembles: string }
  | { kind: 'identicon'; pending: boolean };

const trustedOf = (ref: TokenLogoRef) => ref.trusted ?? (ref.address !== 'native' && isKnownToken(ref.chainId, ref.address));

/** Should the app ask the Omega server for a creator picture? Only for unverified, non-lookalike contract tokens. */
export function wantsCreatorLogo(ref: TokenLogoRef): boolean {
  if (ref.address === 'native' || !CREATOR_LOGO_CHAINS.includes(ref.chainId)) return false;
  return planTokenLogo(ref, { trusted: trustedOf(ref) }).kind === 'unverified';
}

/**
 * The picture to draw, from the plan plus the server's answer (undefined = not asked yet / still loading).
 * A lookalike plan wins over any creator answer: its picture is never shown.
 */
export function resolveTokenVisual(ref: TokenLogoRef, creator: CreatorLogo | undefined): TokenVisual {
  const plan = planTokenLogo(ref, { trusted: trustedOf(ref) });
  if (plan.kind === 'verified') return { kind: 'verified', file: plan.token.file, token: plan.token };
  if (plan.kind === 'lookalike') return { kind: 'lookalike', resembles: plan.resembles };
  const asked = wantsCreatorLogo(ref);
  if (asked && creator?.status === 'image' && /^data:image\/png;base64,/.test(creator.dataUrl)) return { kind: 'creator', uri: creator.dataUrl };
  if (asked && creator?.status === 'lookalike') return { kind: 'lookalike', resembles: creator.resembles ?? 'a verified token' };
  return { kind: 'identicon', pending: asked && !creator };
}

/** Screen-reader label (also says "from the creator · not verified" for creator pictures). */
export function tokenLogoLabel(v: TokenVisual, symbol?: string | null): string {
  const s = symbol ? `${symbol} ` : '';
  switch (v.kind) {
    case 'verified':
      return `${s}logo (verified)`;
    case 'creator':
      return `${s}picture ${CREATOR_MARK_TEXT}`;
    case 'lookalike':
      return `Warning: ${s}looks like ${v.resembles} but is a different contract. Check the address.`;
    case 'identicon':
      return `${s}generated picture from the contract address`;
  }
}

/** Text of the small tag next to a token, or null when no tag is needed (verified logos and identicons). */
export function tokenLogoTagText(v: TokenVisual): string | null {
  if (v.kind === 'creator') return CREATOR_MARK_TEXT;
  if (v.kind === 'lookalike') return `looks like ${v.resembles} · picture hidden`;
  return null;
}

/** Omega API the creator pictures come from (same base as the rest of the app; EXPO_PUBLIC_OMEGA_API_URL overrides). */
export const TOKEN_LOGO_API_BASE = API_BASE;

let shared: CreatorLogoClient | null = null;
/** The one CreatorLogoClient for the whole app (in-memory cache, one request per token). */
export function creatorLogos(): CreatorLogoClient {
  return (shared ??= new CreatorLogoClient({ apiBase: TOKEN_LOGO_API_BASE }));
}

/**
 * A verified token by symbol on a chain (only for screens that know a FIXED asset by name, such as the bridge's ETH / WETH /
 * USDG / USDC). Returns the address the icon is resolved by; null when the symbol is not on the verified list there.
 */
export function verifiedBySymbol(chainId: number, symbol: string): { address: string; symbol: string; name: string } | null {
  const t = VERIFIED_TOKENS.find((x) => x.chainId === chainId && x.symbol === symbol);
  return t ? { address: t.address, symbol: t.symbol, name: t.name } : null;
}
