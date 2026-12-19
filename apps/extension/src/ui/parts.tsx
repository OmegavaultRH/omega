import { createContext, useContext, type ReactNode } from 'react';
import { Stamp } from '@omega/design';
import { formatUnits, getFeature, type AvailabilityLabel, type FeatureId } from '@omega/domain';
import type { Surface } from './lib/types.ts';
import { Icon } from './kit.tsx';

export type RouteName =
  | 'home' | 'protect' | 'privacy' | 'activity' | 'security' | 'proof' | 'swap' | 'send' | 'receive' | 'bridge' | 'settings' | 'missions'
  | 'job' | 'vault' | 'vaults' | 'recovery' | 'pair' | 'sites' | 'review' | 'diagnostics' | 'watch'
  | 'pay' | 'more' | 'wallet' | 'walletNew' | 'walletImport' | 'walletBackup' | 'approve' | 'walletconnect';
export interface Route {
  name: RouteName;
  param?: string;
}
export interface Nav {
  route: Route;
  go: (r: RouteName | Route) => void;
  back: () => void;
  /** Open in the full-page dashboard (complex or permission-prompting flows). */
  full: (r: RouteName | Route) => void;
  surface: Surface;
  /** True when there is a screen to go back to (shows the back button). */
  canBack: boolean;
}
export const NavCtx = createContext<Nav | null>(null);
export function useNav(): Nav {
  const n = useContext(NavCtx);
  if (!n) throw new Error('NavCtx missing');
  return n;
}

/**
 * The only status words used in the extension: Live / Launching soon / Coming soon (packages/domain maturity labels).
 * Keys are kept for call sites: live → Live; local/testnet (needs Omega contracts that are not deployed yet) →
 * Launching soon; design/blocked → Coming soon.
 */
export const MATURITY = {
  live: 'Live',
  local: 'Launching soon',
  testnet: 'Launching soon',
  design: 'Coming soon',
  blocked: 'Coming soon',
} as const;
const MATURITY_TONE: Record<keyof typeof MATURITY, 'live' | 'soon' | 'later'> = { live: 'live', local: 'soon', testnet: 'soon', design: 'later', blocked: 'later' };

/** Everyday words for a transaction's state. The exact internal state stays in the title tooltip for support. */
const STATE_WORD: Record<string, string> = {
  draft: 'Being prepared',
  validating: 'Being checked',
  quoted: 'Price ready',
  simulated: 'Checked',
  review: 'Waiting for your review',
  authorizing: 'Waiting for your wallet',
  submitted: 'Sent · waiting to confirm',
  confirming: 'Waiting to confirm',
  finalized: 'Confirmed',
  failed: 'Failed',
  replaced: 'Replaced by another transaction',
  dropped: 'Dropped by the network',
  rejected: 'Cancelled by you',
  source_submitted: 'Sent · waiting to confirm',
  source_finalized: 'Confirmed on the first chain',
  relaying: 'On its way',
  destination_submitted: 'Arriving',
  destination_finalized: 'Arrived',
  refunded: 'Refunded',
  claim_required: 'Ready for you to claim',
  unknown: 'Unknown',
};
export function stateWord(state: string): string {
  return STATE_WORD[state] ?? state.replace(/_/g, ' ');
}

const AVAILABILITY_LEVEL: Record<AvailabilityLabel, keyof typeof MATURITY> = { Live: 'live', 'Launching soon': 'local', 'Coming soon': 'design' };

/** The registry level for a feature (packages/domain/src/maturity.ts), as a Maturity key. */
export function featureLevel(feature: FeatureId): keyof typeof MATURITY {
  return AVAILABILITY_LEVEL[getFeature(feature).availability];
}

/**
 * A status pill. Prefer `feature`: the label then comes from the feature registry, so it changes when the registry
 * does. `level` is only for states the registry does not describe (for example "not on this network").
 */
export function Maturity({ level: given, feature, detail }: { level?: keyof typeof MATURITY; feature?: FeatureId; detail?: string }) {
  const level = feature ? featureLevel(feature) : (given ?? 'design');
  return (
    <span className={`x-maturity x-maturity--${MATURITY_TONE[level]}`} data-level={level} data-feature={feature}>
      <span className="x-maturity__dot" aria-hidden="true" />
      {MATURITY[level]}
      {detail ? <span className="x-maturity__detail"> · {detail}</span> : null}
    </span>
  );
}

export function ScreenHeader({ title, kicker, end, onBack }: { title: string; kicker?: ReactNode; end?: ReactNode; onBack?: () => void }) {
  const nav = useNav();
  const back = !!onBack || nav.canBack;
  return (
    <header className={`x-shead ${back ? '' : 'is-root'}`}>
      {back ? (
        <button type="button" className="x-back" onClick={onBack ?? nav.back} aria-label="Back (Esc)">
          <Icon name="back" size={18} />
        </button>
      ) : null}
      <div className="x-shead__t">
        {kicker ? <div className="x-micro">{kicker}</div> : null}
        <h1 className="x-title">{title}</h1>
      </div>
      {end ? <div className="x-shead__end">{end}</div> : null}
    </header>
  );
}

export function Section({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`x-sec ${className ?? ''}`}>
      {title ? (
        <header className="x-sec__h">
          <h2 className="x-micro">{title}</h2>
          {aside}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function age(at: number | undefined, now = Date.now()): string {
  if (!at) return 'age unknown';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

export function Source({ provider, block, at, extra }: { provider?: string; block?: bigint | string; at?: number; extra?: string }) {
  return (
    <p className="x-source">
      Data from {provider ?? 'unknown source'}
      {block !== undefined ? ` · block ${Number(block).toLocaleString('en-US')}` : ''} · {age(at)}
      {extra ? ` · ${extra}` : ''}
    </p>
  );
}

export function DemoBand() {
  return (
    <div className="x-demoband" role="note">
      <Stamp kind="demo" size="sm" /> Practice mode: made-up numbers. Nothing here is real, and nothing can be sent.
    </div>
  );
}

export function fmt(raw: bigint, decimals: number, max = 4): string {
  return formatUnits(raw, decimals, { fixedDecimals: Math.min(max, decimals) });
}

export function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="x-link" href={href} target="_blank" rel="noopener noreferrer">
      {children} <span aria-hidden="true">↗</span>
    </a>
  );
}

export function Note({ children, tone = 'plain' }: { children: ReactNode; tone?: 'plain' | 'signal' | 'dotted' }) {
  return <p className={`x-note x-note--${tone}`}>{children}</p>;
}
