/**
 * Which picture a token gets. Identity is always (chainId, address); names and symbols are display text that anyone
 * can copy.
 *
 *  1. verified  : the address is on the verified list → its shipped logo.
 *  2. lookalike : the name or symbol resembles a verified token, a well-known asset or $OMEGA (same skeleton after
 *                 folding look-alike letters, invisible characters, full-width forms and 0/1/5 digits, the checks of
 *                 @omega/chain symbolSkeleton and @omega/domain omegaLookalike) → a warning glyph. A creator image is
 *                 never shown for it, whatever it looks like.
 *  3. otherwise : a creator image may be shown, but only through the Omega API proxy (re-encoded, and refused there
 *                 too when the image itself looks like a verified logo), with a "from the creator · not verified"
 *                 mark. Without one: an identicon generated from the address.
 */
import { IMPERSONATION_SYMBOLS, symbolSkeleton } from '@omega/chain';
import { omegaLookalike } from '@omega/domain/omegaToken';
import { VERIFIED_TOKENS, verifiedToken, type VerifiedToken } from './list.ts';

export interface TokenRef {
  chainId: number;
  /** 0x address or 'native'. */
  address: string;
  symbol?: string | null;
  name?: string | null;
}

export type LookalikeReason = 'symbol_of_verified' | 'name_of_verified' | 'known_symbol' | 'omega';

export type LogoPlan =
  | { kind: 'verified'; token: VerifiedToken }
  | { kind: 'lookalike'; reason: LookalikeReason; resembles: string }
  | { kind: 'unverified' };

/** Skeleton plus digit folding (0→O, 1→I, 5→S), so "U5DG" and "WETH" written "W3TH"-style tricks meet the original. */
export function looseSkeleton(raw: string): string {
  return symbolSkeleton(raw).replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S');
}

const VERIFIED_SYMBOLS = new Map<string, string>();
const VERIFIED_NAMES = new Map<string, string>();
for (const t of VERIFIED_TOKENS) {
  VERIFIED_SYMBOLS.set(looseSkeleton(t.symbol), t.symbol);
  const n = looseSkeleton(t.name);
  if (n.length >= 3) VERIFIED_NAMES.set(n, t.name);
}
const KNOWN = new Map<string, string>((IMPERSONATION_SYMBOLS as readonly string[]).map((s) => [looseSkeleton(s), s]));

/** Does this name/symbol resemble a verified token, a well-known asset or $OMEGA? (Not called for verified addresses.) */
export function lookalikeOf(symbol: string | null | undefined, name: string | null | undefined): { reason: LookalikeReason; resembles: string } | null {
  const s = looseSkeleton(symbol ?? '');
  const n = looseSkeleton(name ?? '');
  if (omegaLookalike(name ?? '', symbol ?? '')) return { reason: 'omega', resembles: 'OMEGA' };
  if (s && VERIFIED_SYMBOLS.has(s)) return { reason: 'symbol_of_verified', resembles: VERIFIED_SYMBOLS.get(s)! };
  if (s && KNOWN.has(s)) return { reason: 'known_symbol', resembles: KNOWN.get(s)! };
  if (n && VERIFIED_NAMES.has(n)) return { reason: 'name_of_verified', resembles: VERIFIED_NAMES.get(n)! };
  if (n && (VERIFIED_SYMBOLS.has(n) || KNOWN.has(n))) return { reason: 'name_of_verified', resembles: VERIFIED_SYMBOLS.get(n) ?? KNOWN.get(n)! };
  return null;
}

/**
 * Plan for a token's picture. `trusted` = the app's own registry already vouches for this exact address (e.g. the
 * official $OMEGA before it is on the verified logo list); such a token is never treated as a lookalike.
 */
export function planTokenLogo(ref: TokenRef, opts: { trusted?: boolean } = {}): LogoPlan {
  const v = verifiedToken(ref.chainId, ref.address);
  if (v) return { kind: 'verified', token: v };
  if (ref.address === 'native') return { kind: 'unverified' };
  if (!opts.trusted) {
    const l = lookalikeOf(ref.symbol, ref.name);
    if (l) return { kind: 'lookalike', ...l };
  }
  return { kind: 'unverified' };
}

export const LOOKALIKE_TEXT = (resembles: string) => `Looks like ${resembles} but is a different contract. Its picture is hidden; check the address.`;
export const CREATOR_MARK_TEXT = 'from the creator · not verified';
