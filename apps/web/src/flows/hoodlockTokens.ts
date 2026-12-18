/**
 * Tokens for the lock form's picker. The list comes from HoodLock's index (hoodlock.tech) and pasted contracts are read
 * on chain: either way the name and symbol are whatever the token contract says. They are cleaned (no hidden or bidi
 * characters, short), and a token that is not on Omega's list but looks like a listed or well-known symbol is marked
 * as a look-alike, so it never reads like the real token in the list or the summary.
 */
import { isAddress } from 'viem';
import { IMPERSONATION_SYMBOLS, sanitizeTokenText, symbolSkeleton } from '@omega/chain';

export interface ListedLockToken {
  address: string;
  symbol: string;
}

export interface HoodLockWalletToken {
  address: `0x${string}`;
  symbol: string;
  name: string;
  decimals: number;
  balance: bigint;
}

/** Clean token text for display: hidden, control and bidi characters removed, whitespace collapsed, length capped. */
export function cleanTokenText(raw: unknown, max: number): string {
  return sanitizeTokenText(String(raw ?? ''), max).text;
}

/**
 * True when a token that is NOT on Omega's list uses (or imitates, through look-alike letters or hidden characters)
 * the symbol of a listed token or a well-known one.
 */
export function isLockLookalike(address: string, rawSymbol: string, listed: readonly ListedLockToken[]): boolean {
  const a = address.toLowerCase();
  if (listed.some((t) => t.address.toLowerCase() === a)) return false;
  const sk = symbolSkeleton(rawSymbol.replace(/^\$+/, ''));
  if (!sk) return false;
  return listed.some((t) => symbolSkeleton(t.symbol) === sk) || (IMPERSONATION_SYMBOLS as readonly string[]).includes(sk);
}

/** HoodLock's `/api/wallet/tokens` answer → tokens with a positive balance, text cleaned. Anything malformed is skipped. */
export function parseHoodLockWalletTokens(j: unknown): (HoodLockWalletToken & { rawSymbol: string })[] {
  const items = (j as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: (HoodLockWalletToken & { rawSymbol: string })[] = [];
  for (const it of items as { token?: { address?: unknown; symbol?: unknown; name?: unknown; decimals?: unknown }; value?: unknown }[]) {
    const a = String(it?.token?.address ?? '');
    const d = Number(it?.token?.decimals ?? 18);
    let bal = 0n;
    try {
      bal = BigInt(String(it?.value ?? '0'));
    } catch {
      continue;
    }
    if (!isAddress(a, { strict: false }) || !Number.isInteger(d) || d < 0 || d > 36 || bal <= 0n) continue;
    const rawSymbol = String(it.token?.symbol ?? '');
    out.push({ address: a.toLowerCase() as `0x${string}`, symbol: cleanTokenText(rawSymbol, 24) || 'TOKEN', name: cleanTokenText(it.token?.name, 48), decimals: d, balance: bal, rawSymbol });
  }
  return out;
}
