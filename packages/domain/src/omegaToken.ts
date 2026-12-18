/**
 * The official $OMEGA token: the ONE place its address is set (web, extension, mobile and marketing all read it).
 *
 * $OMEGA is launched by the founder on Pons (permissionless launchpad on Robinhood Chain 4663). Until that launch
 * the entry is `null` and every surface says "$OMEGA launches on Pons. The official address will appear here."
 * After launch: set `address` (lowercase), `launchpad` and `launchTx` below, then `pnpm typecheck && pnpm vitest run`.
 * Contracts read the same address from `tokens.omega` in contracts/deploy/mainnet.config.json.
 *
 * Dependency-free on purpose (the marketing site imports it as `@omega/domain/omegaToken`).
 */

export type OmegaLaunchpad = 'pons-v3' | 'pons-v2';

export interface OmegaTokenInfo {
  chainId: number;
  /** Lowercase 0x address. Identity is the address, never the name or symbol. */
  address: `0x${string}`;
  symbol: 'OMEGA';
  name: string;
  /** Every Pons launch: 1,000,000,000 tokens with 18 decimals. */
  decimals: 18;
  totalSupply: '1000000000';
  launchpad: OmegaLaunchpad;
  /** Launch transaction hash, for the proof pages. */
  launchTx: `0x${string}` | null;
}

/** Per chain. `null` = not launched yet. Robinhood Chain mainnet is 4663. */
export const OMEGA_TOKEN: Readonly<Record<number, OmegaTokenInfo | null>> = {
  4663: {
    chainId: 4663,
    address: '0xb08efb3599b2fab3df19cef1009524fd168a8fa4',
    symbol: 'OMEGA',
    name: 'Omega',
    decimals: 18,
    totalSupply: '1000000000',
    launchpad: 'pons-v3',
    launchTx: '0x25336ac20912c336c25476053cd77a3f7e984c82c967d7e3debfe266b0da6990',
  },
};

export const OMEGA_CHAIN_ID = 4663;
export const PONS_APP_URL = 'https://ponsfamily.com';

export function omegaToken(chainId: number = OMEGA_CHAIN_ID, registry: Readonly<Record<number, OmegaTokenInfo | null>> = OMEGA_TOKEN): OmegaTokenInfo | null {
  const t = registry[chainId] ?? null;
  if (!t) return null;
  if (!/^0x[0-9a-f]{40}$/.test(t.address)) throw new Error('OMEGA_TOKEN address must be a lowercase 0x address');
  return t;
}

export function isOfficialOmega(chainId: number, address: string, registry: Readonly<Record<number, OmegaTokenInfo | null>> = OMEGA_TOKEN): boolean {
  const t = omegaToken(chainId, registry);
  return !!t && t.address === address.toLowerCase();
}

/** The token's page on Pons (ponsfamily.com/launchpad/<address>, checked 2026-12-15). */
export function ponsTokenUrl(address: string): string {
  return `${PONS_APP_URL}/launchpad/${address.toLowerCase()}`;
}

/** In-app swap path (Omega any-token swap: Uniswap v4 for Pons v3 tokens, the Pons v2 curve venue for v2 curve tokens). */
export function omegaSwapPath(chainId: number = OMEGA_CHAIN_ID, registry: Readonly<Record<number, OmegaTokenInfo | null>> = OMEGA_TOKEN): string | null {
  const t = omegaToken(chainId, registry);
  return t ? `/swap?in=ETH&out=${t.address}` : null;
}

/** Where the official address is published. Every surface points here; no other source counts. */
export const OMEGA_TOKEN_PAGE = 'omegavault.tech/token';

/**
 * Launch-aware wording. Every pre-launch sentence about $OMEGA goes through `omegaLaunchText(pending)`, so the text
 * flips by itself the moment `OMEGA_TOKEN[4663]` is set: no copy edit is needed at launch.
 */
export function omegaLiveText(t: OmegaTokenInfo): string {
  return `$OMEGA is live on Robinhood Chain: ${t.address}. Check it on ${OMEGA_TOKEN_PAGE}.`;
}
export function omegaLaunchText(pending: string, registry: Readonly<Record<number, OmegaTokenInfo | null>> = OMEGA_TOKEN): string {
  const t = omegaToken(OMEGA_CHAIN_ID, registry);
  return t ? omegaLiveText(t) : pending;
}
/** The scam warning, right in both states. */
export function omegaScamWarning(registry: Readonly<Record<number, OmegaTokenInfo | null>> = OMEGA_TOKEN): string {
  return omegaToken(OMEGA_CHAIN_ID, registry)
    ? `Only the address on ${OMEGA_TOKEN_PAGE} is $OMEGA; every other token named OMEGA is a fake.`
    : '$OMEGA has not launched; anyone offering it is a scammer.';
}

/** Plain wording shared by every surface. No price talk, no promised returns. */
export const OMEGA_TOKEN_TEXT = {
  pending: '$OMEGA launches on Pons. The official address will appear here.',
  earn: 'Lock $OMEGA on HoodLock to earn 50% of Omega\'s product fees.',
  earnDetail: 'Each week, half of the fees Omega\'s products take (swaps, bridges, sends, privacy actions, vaults and HoodLock actions) goes to people who have $OMEGA locked on HoodLock. Just holding $OMEGA in a wallet does not count.',
  buy: 'Buy $OMEGA',
  officialLabel: 'Official $OMEGA address',
  lookalike: 'Anyone can make a token called OMEGA. Only this address is the official $OMEGA. Check the whole address before you buy, and never trust an address sent to you in a message.',
  noEarningsYet: 'Omega\'s product fees are collected on chain, but nothing has been paid out to lockers yet.',
  risk: '$OMEGA is a volatile token. Its price can fall to zero. Nothing here promises a return.',
} as const;

// Letters that are often swapped in to fake a name (Greek, Cyrillic, digits).
const CONFUSABLE: Readonly<Record<string, string>> = {
  'Ω': 'O', 'ω': 'O', 'Ο': 'O', 'ο': 'O', 'О': 'O', 'о': 'O', '0': 'O', 'Ø': 'O', 'ø': 'O', 'Ö': 'O', 'ö': 'O',
  'Μ': 'M', 'М': 'M', 'м': 'M', 'Ε': 'E', 'Е': 'E', 'е': 'E', 'Є': 'E', '3': 'E',
  'Γ': 'G', 'Ԍ': 'G', '6': 'G', 'Α': 'A', 'А': 'A', 'а': 'A', 'α': 'A', '4': 'A', '@': 'A',
};

/** Upper-case A–Z only, with look-alike letters folded. "ΩMEGA", "0mega" and "$OMEGA" all become "OMEGA". */
export function foldTokenText(s: string): string {
  return [...s.normalize('NFKC')].map((ch) => CONFUSABLE[ch] ?? ch).join('').toUpperCase().replace(/[^A-Z]/g, '');
}

/**
 * Does this token present itself as $OMEGA? `symbol` = its symbol folds to OMEGA (or starts with it, like
 * "OMEGA2"); `name` = only the name contains OMEGA. Callers must first check the address: the official token is
 * never a copy.
 */
export function omegaLookalike(name: string, symbol: string): 'symbol' | 'name' | null {
  const s = foldTokenText(symbol);
  if (s === 'OMEGA' || s.startsWith('OMEGA')) return 'symbol';
  if (foldTokenText(name).includes('OMEGA')) return 'name';
  return null;
}
