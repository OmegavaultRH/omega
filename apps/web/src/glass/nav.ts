/**
 * Omega Glass information architecture: what the sidebar, the mobile tab bar and the "More" sheet show. Routes and
 * their components stay in app/routes.ts; this file only groups and decorates them.
 */
import type { IconName } from './icons.tsx';
import { TRANSPARENCY_PAGE_OPEN } from '../app/pageFlags.ts';

export interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  /** Short plain line for the More sheet and tooltips. */
  hint: string;
  /** Path prefixes that also mark this item active. */
  match?: readonly string[];
}

export interface NavGroup {
  title: string;
  items: readonly NavItem[];
}

export const NAV: readonly NavGroup[] = [
  { title: '', items: [{ to: '/', label: 'Home', icon: 'home', hint: 'What you own, at a glance' }] },
  {
    title: 'Money',
    items: [
      { to: '/swap', label: 'Swap', icon: 'swap', hint: 'Trade one token for another' },
      { to: '/send', label: 'Send', icon: 'send', hint: 'Pay someone, privately or to Ethereum' },
      { to: '/receive', label: 'Receive', icon: 'receive', hint: 'Your address and QR code' },
      { to: '/bridge', label: 'Bridge', icon: 'bridge', hint: 'Move money to and from Ethereum' },
      { to: '/liquidity', label: 'Liquidity', icon: 'liquidity', hint: 'Your Uniswap positions' },
    ],
  },
  {
    title: 'Protect',
    items: [
      { to: '/vaults', label: 'Vaults', icon: 'vault', hint: 'Your protected safe, keys and backup' },
      { to: '/agents', label: 'Agents', icon: 'wallet', hint: 'Wallets your AI agents can use, with limits you set' },
      { to: '/security', label: 'Security', icon: 'security', hint: 'Who can spend your tokens' },
    ],
  },
  {
    title: 'Earn',
    items: [{ to: '/rewards', label: 'Rewards', icon: 'rewards', hint: 'HoodLock locks and weekly $OMEGA locker rewards' }],
  },
  {
    title: 'Proof',
    items: [
      { to: '/activity', label: 'Activity', icon: 'activity', hint: 'Everything you sent, newest first', match: ['/review'] },
      ...(TRANSPARENCY_PAGE_OPEN ? [{ to: '/transparency', label: 'Transparency', icon: 'proof', hint: 'Where the fees go, no wallet needed' } as const] : []),
    ],
  },
];

export const NAV_FOOT: readonly NavItem[] = [
  { to: '/settings', label: 'Settings', icon: 'settings', hint: 'Network, wallet, look and feel' },
  { to: '/help', label: 'Help', icon: 'help', hint: 'Guides in plain words' },
];

/** Signer and founder tools: never in the main nav, reachable from Settings, the command palette and More. */
export const NAV_ADMIN: readonly NavItem[] = [
  { to: '/fees', label: 'Fees', icon: 'fees', hint: 'Fee table and multisig fee changes (signers only)' },
  { to: '/admin/deploy', label: 'Deploy contracts', icon: 'deploy', hint: 'Founder: sign the deployment in your own wallet' },
];

/** Mobile bottom tabs (the fifth opens the More sheet). */
export const TABS: readonly NavItem[] = [
  { to: '/', label: 'Home', icon: 'home', hint: '' },
  { to: '/swap', label: 'Swap', icon: 'swap', hint: '' },
  { to: '/vaults', label: 'Vault', icon: 'vault', hint: '' },
  { to: '/activity', label: 'Activity', icon: 'activity', hint: '', match: ['/review'] },
];

export function isActive(item: Pick<NavItem, 'to' | 'match'>, pathname: string): boolean {
  if (item.to === '/') return pathname === '/';
  const hit = (p: string) => pathname === p || pathname.startsWith(p + '/');
  return hit(item.to) || (item.match ?? []).some(hit);
}

/** Section title for the top bar crumb. */
export function crumbFor(pathname: string): { group: string; label: string } | null {
  for (const g of NAV) for (const i of g.items) if (isActive(i, pathname)) return { group: g.title, label: i.label };
  for (const i of NAV_FOOT) if (isActive(i, pathname)) return { group: 'System', label: i.label };
  for (const i of NAV_ADMIN) if (isActive(i, pathname)) return { group: 'Admin', label: i.label };
  return null;
}
