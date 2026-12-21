import { privacyToolsRouted, TRANSPARENCY_PAGE_OPEN } from './pageFlags.ts';
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

export interface RouteDef {
  path: string;
  title: string;
  group: 'Home' | 'Protect' | 'Move' | 'Check' | 'Proof' | 'System';
  /** Shown in the nav and command palette. */
  hint: string;
  nav: boolean;
  key?: string;
  component: LazyExoticComponent<ComponentType<{ params: Record<string, string> }>>;
}

const page = (f: () => Promise<{ default: ComponentType<{ params: Record<string, string> }> }>) => lazy(f);

export const ROUTES: readonly RouteDef[] = [
  { path: '/', title: 'Overview', group: 'Home', hint: 'What you own, at a glance', nav: true, key: 'O', component: page(() => import('../pages/Overview.tsx')) },
  { path: '/vaults', title: 'Vaults', group: 'Protect', hint: 'Your protected safe, its keys and backup', nav: true, key: 'V', component: page(() => import('../pages/Vaults.tsx')) },
  { path: '/agents', title: 'Agents', group: 'Protect', hint: 'Wallets your AI agents can use, with limits you set', nav: true, component: page(() => import('../pages/Agents.tsx')) },
  privacyToolsRouted()
    ? { path: '/privacy', title: 'Privacy', group: 'Protect', hint: 'Privacy pools and private addresses', nav: false, component: page(() => import('../pages/Privacy.tsx')) }
    : { path: '/privacy', title: 'Privacy', group: 'Protect', hint: 'Moved to Help', nav: false, component: page(() => import('../pages/PrivacyMoved.tsx')) },
  { path: '/swap', title: 'Swap', group: 'Move', hint: 'Trade one token for another', nav: true, key: 'W', component: page(() => import('../pages/Swap.tsx')) },
  { path: '/send', title: 'Send', group: 'Move', hint: 'Pay someone', nav: true, component: page(() => import('../pages/Send.tsx')) },
  { path: '/receive', title: 'Receive', group: 'Move', hint: 'Your address and QR code', nav: true, component: page(() => import('../pages/Receive.tsx')) },
  { path: '/bridge', title: 'Bridge', group: 'Move', hint: 'Move money to and from Ethereum', nav: true, component: page(() => import('../pages/Bridge.tsx')) },
  { path: '/liquidity', title: 'Liquidity', group: 'Move', hint: 'Your Uniswap positions (view only)', nav: true, component: page(() => import('../pages/Liquidity.tsx')) },
  { path: '/security', title: 'Security', group: 'Check', hint: 'Check who can spend your tokens', nav: true, key: 'X', component: page(() => import('../pages/Security.tsx')) },
  { path: '/activity', title: 'Activity', group: 'Check', hint: 'Everything you sent, newest first', nav: true, component: page(() => import('../pages/Activity.tsx')) },
  { path: '/rewards', title: 'Rewards', group: 'Proof', hint: 'HoodLock locks and weekly $OMEGA locker rewards', nav: true, component: page(() => import('../pages/Rewards.tsx')) },
  // Hidden until Omega has users and has earned fees (app/pageFlags.ts).
  ...(TRANSPARENCY_PAGE_OPEN ? [{ path: '/transparency', title: 'Transparency', group: 'Proof', hint: 'Where the fees go, no wallet needed', nav: true, component: page(() => import('../pages/Transparency.tsx')) } as const] : []),
  { path: '/fees', title: 'Fees', group: 'System', hint: 'Fee table and multisig fee changes (signers only)', nav: false, component: page(() => import('../pages/Fees.tsx')) },
  { path: '/ceremony', title: 'Proof setup', group: 'System', hint: 'Why privacy-pool proofs need no setup ceremony', nav: false, component: page(() => import('../pages/Ceremony.tsx')) },
  { path: '/admin/activate', title: 'Switch on swap routes', group: 'System', hint: 'Switch on Omega swap routes once their public waiting period is over (any wallet)', nav: false, component: page(() => import('../pages/AdminActivate.tsx')) },
  { path: '/admin/deploy', title: 'Deploy contracts', group: 'System', hint: 'Founder: sign the contract deployment in your own wallet', nav: false, component: page(() => import('../pages/AdminDeploy.tsx')) },
  { path: '/settings', title: 'Settings', group: 'System', hint: 'Network, wallet, look and feel', nav: true, component: page(() => import('../pages/Settings.tsx')) },
  { path: '/help', title: 'Help', group: 'System', hint: 'Guides in plain words', nav: true, component: page(() => import('../pages/Help.tsx')) },
  { path: '/help/*', title: 'Help', group: 'System', hint: '', nav: false, component: page(() => import('../pages/Help.tsx')) },
  { path: '/states', title: 'States', group: 'System', hint: 'How screens look when empty or broken', nav: false, component: page(() => import('../pages/States.tsx')) },
  { path: '/handoff', title: 'Handoff', group: 'Check', hint: '', nav: false, component: page(() => import('../pages/Handoff.tsx')) },
  { path: '/review/:jobId', title: 'Review', group: 'Check', hint: '', nav: false, component: page(() => import('../pages/Review.tsx')) },
];

export const GROUP_ORDER: RouteDef['group'][] = ['Home', 'Protect', 'Move', 'Check', 'Proof', 'System'];
