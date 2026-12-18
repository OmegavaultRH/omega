/**
 * Omega Glass line icons (24 × 24, 1.6 stroke, round joins). Decorative by default (aria-hidden); the text next to
 * them is the accessible name.
 */
import type { ReactNode, SVGProps } from 'react';

export type IconName =
  | 'home' | 'vault' | 'privacy' | 'swap' | 'bridge' | 'liquidity' | 'security' | 'activity' | 'rewards' | 'proof'
  | 'settings' | 'help' | 'send' | 'receive' | 'more' | 'search' | 'sun' | 'moon' | 'auto' | 'close' | 'chevron'
  | 'copy' | 'wallet' | 'lock' | 'fees' | 'ceremony' | 'deploy' | 'bell' | 'check' | 'link' | 'states' | 'plus' | 'grid' | 'review';

const P: Record<IconName, ReactNode> = {
  home: <><path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z" /></>,
  vault: <><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><circle cx="12" cy="12" r="3.2" /><path d="M12 8.8V7.5M12 16.5v-1.3M15.2 12h1.3M7.5 12h1.3M7 19.5v1M17 19.5v1" /></>,
  privacy: <><path d="M3 12s3.3-6 9-6c1.9 0 3.5.7 4.8 1.6M21 12s-3.3 6-9 6c-1.9 0-3.5-.7-4.8-1.6" /><path d="M9.6 14.4A3.4 3.4 0 0 1 14.4 9.6M4 20 20 4" /></>,
  swap: <><path d="M7 4 3.5 7.5 7 11M3.5 7.5H17M17 13l3.5 3.5L17 20M20.5 16.5H7" /></>,
  bridge: <><path d="M2.5 16.5h19M5 16.5V11M19 16.5V11M2.5 9c3 0 6.5 4 9.5 4s6.5-4 9.5-4M9 12.2v4.3M15 12.2v4.3" /></>,
  liquidity: <><path d="M12 3.5s6 6.4 6 10.5a6 6 0 0 1-12 0c0-4.1 6-10.5 6-10.5z" /><path d="M9 14.5a3 3 0 0 0 3 3" /></>,
  security: <><path d="M12 3 5 5.8v5.4c0 4.4 3 8 7 9.8 4-1.8 7-5.4 7-9.8V5.8z" /><path d="m9 12 2.2 2.2L15.5 10" /></>,
  activity: <><path d="M3 12h3.5l2.5-6 4 12 2.5-6H21" /></>,
  rewards: <><path d="M12 3.5 14.3 9l5.7.4-4.4 3.7 1.4 5.6L12 15.6l-5 3.1 1.4-5.6L4 9.4 9.7 9z" /></>,
  proof: <><path d="M12 4v16M5 8h14M5 8l-2.5 6a3.2 3.2 0 0 0 5 0zM19 8l-2.5 6a3.2 3.2 0 0 0 5 0zM8 20h8" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.5-2-3.4-2.3.9a7.5 7.5 0 0 0-2.6-1.5L14 2.6h-4l-.5 2.4a7.5 7.5 0 0 0-2.6 1.5l-2.3-.9-2 3.4 2 1.5a7.6 7.6 0 0 0 0 3l-2 1.5 2 3.4 2.3-.9a7.5 7.5 0 0 0 2.6 1.5l.5 2.4h4l.5-2.4a7.5 7.5 0 0 0 2.6-1.5l2.3.9 2-3.4z" /></>,
  help: <><circle cx="12" cy="12" r="8.5" /><path d="M9.6 9.5a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.7M12 16.8v.2" /></>,
  send: <><path d="M7 17 17 7M8.5 7H17v8.5" /></>,
  receive: <><path d="M17 7 7 17M15.5 17H7V8.5" /></>,
  more: <><circle cx="5.5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="18.5" cy="12" r="1.3" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></>,
  moon: <><path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" /></>,
  auto: <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v17A8.5 8.5 0 0 0 12 3.5z" fill="currentColor" stroke="none" /></>,
  close: <><path d="M6 6l12 12M18 6 6 18" /></>,
  chevron: <><path d="m9 5 7 7-7 7" /></>,
  copy: <><rect x="8.5" y="8.5" width="11" height="11" rx="2.5" /><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" /></>,
  wallet: <><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3" /><rect x="4" y="8" width="16.5" height="11" rx="2.5" /><circle cx="16.5" cy="13.5" r="1.2" /></>,
  lock: <><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5M12 14.5v2.5" /></>,
  fees: <><path d="M5 19 19 5" /><circle cx="7" cy="7" r="2.5" /><circle cx="17" cy="17" r="2.5" /></>,
  ceremony: <><path d="M12 3v3M12 18v3M3 12h3M18 12h3" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="1.2" /></>,
  deploy: <><path d="M12 3.5c3 2 4.5 5 4.5 8.5l-2 3h-5l-2-3c0-3.5 1.5-6.5 4.5-8.5z" /><circle cx="12" cy="10" r="1.6" /><path d="M9.5 15 7 18.5h3.5M14.5 15l2.5 3.5h-3.5M12 17.5v3" /></>,
  bell: <><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></>,
  check: <><path d="m5 12.5 4.5 4.5L19 7.5" /></>,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>,
  states: <><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" strokeDasharray="2 2" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  grid: <><rect x="4" y="4" width="6.5" height="6.5" rx="1.6" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" /></>,
  review: <><rect x="5" y="3.5" width="14" height="17" rx="2.5" /><path d="M8.5 8h7M8.5 12h7M8.5 16h4" /></>,
};

export function Icon({ name, size = 20, ...rest }: { name: IconName; size?: number } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className="g-icon" {...rest}>
      {P[name]}
    </svg>
  );
}
