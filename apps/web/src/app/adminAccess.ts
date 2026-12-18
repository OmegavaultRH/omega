/**
 * Team-only pages (/admin/*): shown only while a team wallet is CONNECTED (a watched address does not count).
 *
 * This hides the founder tools from everyone else; it is not what keeps the contracts safe. Every admin action is
 * checked on chain by the contract's own roles, so a stranger who forces the page open still cannot do anything.
 */
import { getAddress, type Address } from 'viem';

/** Omega's own wallets: founder (every role), core deployer, privacy add-on deployer. */
export const TEAM_WALLETS: readonly Address[] = [
  '0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c', // founder: owner, guardian, fee admin, privacy admin
  '0x9E698A48C9A6009559E235271683990D40F4aB75', // core + swap router deployer (2026-12-15/16)
  '0x887e7671Bc6eFF92fC48B96E36cc80E06f4be539', // privacy add-on deployer (2026-12-17)
];

/** Extra wallets for a build (comma list), e.g. the synthetic deployers of the E2E rehearsals. Empty in production. */
const EXTRA = String(import.meta.env.VITE_TEAM_WALLETS ?? '')
  .split(',')
  .map((a) => a.trim().toLowerCase())
  .filter((a) => /^0x[0-9a-f]{40}$/.test(a));
const TEAM = new Set([...TEAM_WALLETS.map((a) => a.toLowerCase()), ...EXTRA]);
/** Local builds (dev server, devnet E2E) are never deployed: their admin pages stay open for any connected wallet. */
const OPEN_LOCALLY = import.meta.env.MODE !== 'production' && import.meta.env.MODE !== 'test';

export function isTeamWallet(account: string | null | undefined): boolean {
  if (!account || !/^0x[0-9a-fA-F]{40}$/.test(account)) return false;
  return TEAM.has(getAddress(account).toLowerCase());
}

/** Paths that need a connected team wallet. */
export function isTeamOnlyPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

/** Whether the current view may open team-only pages: a connected wallet (not a watched address) that is a team wallet. */
export function teamAccess(v: { connected: boolean; accountSource: 'wallet' | 'watched' | null; account: string | null }): boolean {
  return v.connected && v.accountSource === 'wallet' && (OPEN_LOCALLY || isTeamWallet(v.account));
}
