/** App information architecture (pure data; tested). Five tabs; everything else is reachable from More. */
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
export const MORE_GROUPS: readonly { label: string; items: readonly MoreEntry[] }[] = [
  {
    label: 'Wallet',
    items: [
      { route: '/wallet', title: 'Wallet & accounts', line: 'Your keys on this phone, recovery phrase, accounts.', icon: 'wallet', feature: 'local-key-storage' },
      { route: '/activity', title: 'Activity', line: 'Everything you prepared or sent from this phone.', icon: 'activity' },
      { route: '/connect', title: 'Watch an address', line: 'See any address without being able to send from it.', icon: 'eye' },
    ],
  },
  {
    label: 'Quantum vault',
    items: [
      { route: '/vault/create', title: 'Device key', line: 'A post-quantum key that stays locked on this phone.', icon: 'key', feature: 'pq-vault' },
      { route: '/vault/protect', title: 'Protect funds', line: 'Move money from your wallet into your vault.', icon: 'vault', feature: 'pq-vault' },
      { route: '/vault/recovery', title: 'Recovery kit', line: 'A backup that gets you back in if you lose this phone.', icon: 'doc', feature: 'vault-recovery' },
      { route: '/pair', title: 'Link a device', line: 'Scan a code and match 6 digits on both screens.', icon: 'scan', feature: 'device-authorization' },
      { route: '/devices', title: 'Devices', line: 'Phones and computers that can approve for your vault.', icon: 'devices', feature: 'device-authorization' },
      { route: '/vault/manage', title: 'Your vault', line: 'Withdraw, cancel or finish a recovery: approved by this phone’s key.', icon: 'vault', feature: 'pq-vault' },
      { route: '/vault/recover', title: 'Recover a vault', line: 'Lost every device? Start a recovery with your kit.', icon: 'doc', feature: 'vault-recovery' },
      { route: '/send', title: 'Withdraw from vault', line: 'Send from your vault with your device key.', icon: 'send', feature: 'pq-vault' },
    ],
  },
  {
    label: 'Markets & locks',
    items: [
      { route: '/bridge', title: 'Bridge', line: 'Move money to or from Ethereum. Compare the official bridge and faster partners.', icon: 'bridge', feature: 'partner-bridges' },
      { route: '/hoodlock', title: 'HoodLock', line: 'Lock tokens, extend a lock, or take them out. Terms first.', icon: 'lock', feature: 'hoodlock-actions' },
      { route: '/rewards', title: 'Rewards & proof', line: 'Your HoodLock locks, and how weekly rewards will work.', icon: 'gift', feature: 'weekly-rewards' },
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
