/**
 * The verified token list: tokens whose logo was taken from a reputable source and checked BY ADDRESS on chain
 * (scripts/build-logos.mjs). Logos ship inside each app and are served from the app's own origin under
 * TOKEN_LOGO_BASE; no third-party request is ever made to show them.
 *
 * "Verified" here means only "this logo belongs to this contract". It says nothing about whether a token is safe to
 * buy; the swap risk check still runs for every token that is not on the app's own registry.
 */
import { VERIFIED_TOKENS, MANIFEST_SOURCES } from './manifest.generated.ts';
import type { VerifiedToken } from './types.ts';

export { VERIFIED_TOKENS, MANIFEST_SOURCES };
export type { VerifiedToken };

/** Path the apps serve the logo files from (copied from packages/tokens/logos at build time). */
export const TOKEN_LOGO_BASE = '/token-logos/';

const key = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`;
const BY_KEY = new Map(VERIFIED_TOKENS.map((t) => [key(t.chainId, t.address), t]));

/** The verified entry for exactly this chain and address ('native' for the gas token), or null. Never by symbol. */
export function verifiedToken(chainId: number, address: string): VerifiedToken | null {
  return BY_KEY.get(key(chainId, address)) ?? null;
}

/** URL of a verified logo on the app's own origin. `base` lets an app serve it from another local path. */
export function verifiedLogoUrl(t: Pick<VerifiedToken, 'file'>, base: string = TOKEN_LOGO_BASE): string {
  return `${base.replace(/\/?$/, '/')}${t.file}`;
}

/** Distinct logo files (several tokens can share one). */
export function logoFiles(): string[] {
  return [...new Set(VERIFIED_TOKENS.map((t) => t.file))].sort();
}
