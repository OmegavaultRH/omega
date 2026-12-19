/** App information architecture (pure data; tested). Five tabs (four in the store build); everything else is reachable from More. */
import { STORE_BUILD_HIDDEN_ROUTES, STORE_BUILD_HIDDEN_TABS, STORE_BUILD_HIDES_TOKEN_PROMOTION } from './storeBuild';

export type TabIcon = 'home' | 'swap' | 'move' | 'privacy' | 'more';

export const TAB_ITEMS: readonly { name: string; label: string; icon: TabIcon; path: string }[] = [
  { name: 'index', label: 'Home', icon: 'home', path: '/' },
  { name: 'swap', label: 'Swap', icon: 'swap', path: '/swap' },
  { name: 'move', label: 'Send', icon: 'move', path: '/move' },
  { name: 'privacy', label: 'Privacy', icon: 'privacy', path: '/privacy' },
  { name: 'more', label: 'More', icon: 'more', path: '/more' },
];

export interface MoreEntry {
  route: string;
  title: string;
  line: string;
  icon: string;
  /** Registry feature for the availability label (never hard-coded where a registry entry exists). */
  feature?: string;
}

/** Everything else the app does, grouped. Every route here must exist under app/. */
const ALL_MORE_GROUPS: readonly { label: string; items: readonly MoreEntry[] }[] = [
  {
    label: 'Wallet',
    items: [
      { route: '/wallet', title: 'Wallet & accounts', line: 'Your keys on this phone, recovery phrase, accounts.', icon: 'wallet', feature: 'local-key-storage' },
      { route: '/activity', title: 'Activity', line: 'Everything you prepared or sent from this phone.', icon: 'activity' },
      { route: '/stealth', title: 'Stealth addresses', line: 'Get paid at a fresh one-time address every time.', icon: 'stealth', feature: 'stealth-addresses' },
      { route: '/connect', title: 'Watch an address', line: 'See any address without being able to send from it.', icon: 'eye' },
    ],
  },
  {
    label: 'Quantum vault',
    items: [
      { route: '/vault/create', title: 'Create your vault', line: 'A post-quantum key on this phone, backed up by 24 words.', icon: 'key', feature: 'pq-vault' },
      { route: '/vault/protect', title: 'Protect funds', line: 'Move money from your wallet into your vault.', icon: 'vault', feature: 'pq-vault' },
      { route: '/vault/words', title: 'New backup words', line: 'Replace your vault backup with 24 new words.', icon: 'doc', feature: 'vault-recovery' },
      { route: '/pair', title: 'Link a device', line: 'Scan a code and match 6 digits on both screens.', icon: 'scan', feature: 'device-authorization' },
      { route: '/devices', title: 'Devices', line: 'Phones and computers that can approve for your vault.', icon: 'devices', feature: 'device-authorization' },
      { route: '/vault/manage', title: 'Your vault', line: 'Activate, withdraw, cancel or finish a recovery: approved by this phone’s key.', icon: 'vault', feature: 'pq-vault' },
      { route: '/vault/recover', title: 'Recover a vault', line: 'Lost every device? Start a recovery with your 24 words.', icon: 'doc', feature: 'vault-recovery' },
      { route: '/send', title: 'Withdraw from vault', line: 'Send from your vault with your device key.', icon: 'send', feature: 'pq-vault' },
    ],
  },
  {
    label: 'Markets & locks',
    items: [
      { route: '/bridge', title: 'Bridge', line: 'Move money to or from Ethereum. Compare the official bridge and faster partners.', icon: 'bridge', feature: 'partner-bridges' },
      { route: '/hoodlock', title: 'HoodLock', line: 'Lock tokens, extend a lock, or take them out. Terms first.', icon: 'lock', feature: 'hoodlock-actions' },
      STORE_BUILD_HIDES_TOKEN_PROMOTION
        ? { route: '/rewards', title: 'Your HoodLock locks', line: 'Locks held by the address you look at.', icon: 'lock', feature: 'hoodlock-read' }
        : { route: '/rewards', title: 'Rewards & proof', line: 'Your HoodLock locks, and how weekly rewards will work.', icon: 'gift', feature: 'weekly-rewards' },
    ],
  },
  {
    label: 'Safety',
    items: [
      { route: '/security', title: 'Security check', line: 'Spending permissions you gave, and how to remove them.', icon: 'shield', feature: 'allowance-review' },
      { route: '/missions', title: 'Setup checklist', line: 'A few steps to set things up safely. No points.', icon: 'flag', feature: 'missions' },
      { route: '/settings', title: 'Settings', line: 'Appearance, locking, Face ID, haptics, networks.', icon: 'settings' },
    ],
  },
];

/** Tabs shown in the tab bar: the store build leaves out tabs for features the phone cannot do (src/lib/storeBuild.ts). */
export const VISIBLE_TAB_ITEMS = TAB_ITEMS.filter((t) => !STORE_BUILD_HIDDEN_TABS.has(t.name));

/** More, without the routes the store build hides. */
export const MORE_GROUPS: readonly { label: string; items: readonly MoreEntry[] }[] = ALL_MORE_GROUPS.map((g) => ({ label: g.label, items: g.items.filter((e) => !STORE_BUILD_HIDDEN_ROUTES.has(e.route)) })).filter((g) => g.items.length > 0);
