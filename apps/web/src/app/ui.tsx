/**
 * Web-app wrappers around @omega/design. Where the design system has no component yet (feature-state stamp words,
 * freshness line, page header, link), the local one lives here.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { describeAge, ErrorState, Skeleton, Stamp, type StampKind } from '@omega/design';
import type { AvailabilityLabel, FeatureId, OmegaErrorCode, RecoveryActionId } from '@omega/domain';
import { getFeature } from '@omega/domain';
import { DEV_SETTINGS } from '../state/settings.ts';

/** Error actions only a developer build can follow (the live site's RPC is fixed). */
export const DEV_ONLY_ACTIONS: readonly RecoveryActionId[] = DEV_SETTINGS ? [] : ['useOtherRpc'];
import { isPlainClick, navigate, navCount } from '../lib/router.ts';
import { useStore } from '../lib/store.ts';
import { openConnectWallet } from '../state/walletPanel.ts';
import type { QueryState } from '../data/queryCache.ts';

export function cx(...p: (string | false | null | undefined)[]): string {
  return p.filter(Boolean).join(' ');
}

/** In-app link (History API). Modified clicks fall through to the browser. */
export function Link({ to, children, className, ...rest }: { to: string; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  return (
    <a
      href={to}
      className={className}
      {...rest}
      onClick={(e) => {
        rest.onClick?.(e);
        if (!isPlainClick(e)) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

const AVAIL_CLASS: Record<AvailabilityLabel, string> = {
  Live: 'w-state--live',
  'Launching soon': 'w-state--launching',
  'Coming soon': 'w-state--coming',
};

/** Feature-state word printed as a stamp. The only allowed words come from @omega/domain AVAILABILITY_LABELS. */
/** Status badges are off: see StateWord. */
const SHOW_STATUS_BADGES = false;

export function StateWord({ label, detail, size = 'sm', keep = false }: { label: AvailabilityLabel; detail?: string; size?: 'sm' | 'md'; keep?: boolean }) {
  // No status badges ("Live · works today", "Launching soon", "Coming soon") in the app (owner 2026-12-17). The page
  // text says what can't be used yet. Kept as a component so the call sites and feature registry stay unchanged.
  if (!SHOW_STATUS_BADGES) return null;
  return (
    <span className={cx('om-stamp', `om-stamp--${size}`, 'w-state', AVAIL_CLASS[label])}>
      <span className="w-state__l">{label}</span>
      {detail ? <span className={cx('om-stamp__detail', keep && 'om-stamp__detail--keep')}> · {detail}</span> : null}
    </span>
  );
}

/** `what` names the part the stamp describes when a header carries several stamps. */
export function FeatureStamp({ id, size, what }: { id: FeatureId; size?: 'sm' | 'md'; what?: string }) {
  const f = getFeature(id);
  const detail = what ?? AVAIL_PLAIN[f.availability];
  if (!SHOW_STATUS_BADGES) return null;
  return (
    <span title={`${f.name}: ${f.availabilityText}`} className="w-stampwrap">
      <StateWord label={f.availability} size={size} {...(detail ? { detail } : {})} />
    </span>
  );
}

/** Plain words for every transaction state (the exact state id stays in the record and tooltips). */
export const JOB_STATE_WORD: Record<string, string> = {
  draft: 'not started',
  validating: 'checking',
  quoted: 'priced',
  simulated: 'test-run done',
  review: 'waiting for you to check',
  authorizing: 'waiting for your wallet',
  submitted: 'sent',
  confirming: 'confirmed',
  finalized: 'confirmed · settled',
  failed: 'failed',
  replaced: 'replaced by another',
  dropped: 'dropped by the network',
  rejected: 'you said no',
  source_submitted: 'sent',
  source_finalized: 'left the first chain',
  relaying: 'on its way',
  destination_submitted: 'arriving',
  destination_finalized: 'arrived',
  refunded: 'refunded',
  claim_required: 'ready to collect',
  unknown: 'unknown',
};

/** Plain words printed after the availability label, so a beginner knows what it means for them. */
export const AVAIL_PLAIN: Record<AvailabilityLabel, string> = {
  Live: 'works today',
  'Launching soon': 'opens when its contracts launch',
  'Coming soon': 'not open yet',
};

/**
 * One status line for a page that covers several features: features with the same availability share one
 * stamp (no repeated status words). Exact names and per-feature notes stay in the tooltip. With several stamps, `what`
 * names the part each one covers (kept on phones, where the tooltip cannot be read).
 */
export function FeatureStatus({ ids, extra, what }: { ids: readonly FeatureId[]; extra?: string; what?: Partial<Record<AvailabilityLabel, string>> }) {
  if (!SHOW_STATUS_BADGES) return null;
  const groups = new Map<AvailabilityLabel, ReturnType<typeof getFeature>[]>();
  for (const id of ids) {
    const f = getFeature(id);
    groups.set(f.availability, [...(groups.get(f.availability) ?? []), f]);
  }
  return (
    <>
      {[...groups].map(([label, fs]) => (
        <span key={label} className="w-stampwrap" title={fs.map((f) => `${f.name}: ${f.availabilityText}`).join('\n\n')}>
          {what?.[label] ? <StateWord label={label} detail={what[label]} keep /> : <StateWord label={label} detail={[AVAIL_PLAIN[label], extra ?? ''].filter(Boolean).join(' · ')} />}
        </span>
      ))}
    </>
  );
}

/**
 * Route header: kicker (group · index), focusable h1 (focus moves here after navigation), feature stamps, lede.
 */
export function PageHeader({ kicker, title, lede, stamps, actions }: { kicker: string; title: string; lede?: ReactNode; stamps?: ReactNode; actions?: ReactNode }) {
  const h = useRef<HTMLHeadingElement>(null);
  const n = useStore(navCount);
  useEffect(() => {
    if (n > 0) h.current?.focus({ preventScroll: false });
  }, [n]);
  useEffect(() => {
    document.title = `${title} · OMEGA`;
  }, [title]);
  return (
    <header className="w-page__h">
      <p className="om-micro w-page__kicker">{kicker}</p>
      <div className="w-page__titlerow">
        <h1 className="om-display w-page__title" tabIndex={-1} ref={h} id="page-title">
          {title}
        </h1>
        {stamps ? <div className="w-page__stamps">{stamps}</div> : null}
      </div>
      {lede ? <p className="w-page__lede">{lede}</p> : null}
      {actions ? <div className="w-page__actions">{actions}</div> : null}
    </header>
  );
}

/** A printed section: rule, micro heading, optional aside. Not a card. `n` is kept for callers but no longer shown. */
export function Section({ title, aside, children, className, id }: { n?: string; title: string; aside?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section className={cx('w-sec', className)} aria-labelledby={id ? `${id}-h` : undefined} id={id}>
      <header className="w-sec__h">
        <h2 className="om-label w-sec__title" id={id ? `${id}-h` : undefined}>
          {title}
        </h2>
        {aside ? <div className="w-sec__aside">{aside}</div> : null}
      </header>
      <div className="w-sec__body">{children}</div>
    </section>
  );
}

/** Provenance line printed under every live figure: source · block · age, with STALE when old. */
/** `brief` shows only "Updated … ago" (no source host, no block number). */
export function Freshness({ q, staleAfterMs = 60_000, now = Date.now(), label, brief = false }: { q: Pick<QueryState<unknown>, 'source' | 'block' | 'updatedAt' | 'fetching' | 'slow'>; staleAfterMs?: number; now?: number; label?: string; brief?: boolean }) {
  if (!q.updatedAt) return <p className="w-fresh om-data">{label ? `${label} · ` : ''}Not loaded yet</p>;
  const age = Math.max(0, Math.round((now - q.updatedAt) / 1000));
  const stale = now - q.updatedAt > staleAfterMs;
  return (
    <p className={cx('w-fresh om-data', stale && 'is-stale')}>
      {label ? `${label} · ` : ''}Updated {describeAge(age)} ago{brief ? '' : ` · from ${q.source ?? 'unknown'}`}
      {!brief && q.block !== undefined ? ` · block ${q.block.toLocaleString('en-US')}` : ''}
      {q.fetching ? ' · refreshing' : ''}
      {stale ? (
        <>
          {' '}
          <Stamp kind="stale" size="sm" detail={describeAge(age)} />
        </>
      ) : null}
    </p>
  );
}

/** Recovery handler for ErrorState actions (ids from @omega/domain ERROR_SPECS). Never retries a write. */
/**
 * Every value an error message template can ask for ({lastUpdated}, {chainId}, …), so a screen never shows a raw
 * `{placeholder}`. Given values win; the rest are plain words.
 */
export function errorParams(given: Record<string, string | number | undefined> = {}): Record<string, string | number> {
  const defaults: Record<string, string> = { lastUpdated: 'not loaded yet', chainId: 'another network', expected: 'the right network', required: 'more ETH', available: 'less than that', age: 'a while', fiat: 'dollars' };
  const out: Record<string, string | number> = { ...defaults };
  for (const [k, v] of Object.entries(given)) if (v !== undefined) out[k] = v;
  return out;
}

export function useRecovery(retry?: () => void, extra: Partial<Record<RecoveryActionId, () => void>> = {}): (a: RecoveryActionId) => void {
  return (a) => {
    const own = extra[a];
    if (own) return own();
    switch (a) {
      case 'retryRead':
      case 'requote':
      case 'reviewAgain':
        retry?.();
        break;
      case 'connect':
        openConnectWallet();
        break;
      case 'switchNetwork':
        navigate('/settings#wallet');
        break;
      case 'useOtherRpc':
        navigate('/settings#endpoints');
        break;
      case 'useOtherDevice':
      case 'startRecovery':
      case 'unlock':
      case 'setUpRecovery':
        navigate('/vaults');
        break;
      case 'checkStatus':
      case 'openExplorer':
        navigate('/activity');
        break;
      default:
        break;
    }
  };
}

/**
 * Render a query: dotted skeleton while first loading, slow notice past the threshold, taxonomy error with
 * recovery, otherwise children(data). Keeps showing previous data while refreshing.
 */
export function QueryView<T>({ q, label, children, rows = 3 }: { q: QueryState<T> & { refetch: () => void }; label: string; children: (data: T) => ReactNode; rows?: number }) {
  const onAction = useRecovery(q.refetch);
  if (q.status === 'error' && q.data === undefined) {
    return <ErrorState code={(q.errorCode ?? 'unknown') as OmegaErrorCode} params={errorParams({ lastUpdated: q.updatedAt ? new Date(q.updatedAt).toLocaleTimeString() : undefined })} onAction={onAction} hideActions={DEV_ONLY_ACTIONS} {...(q.error ? { detail: q.error } : {})} />;
  }
  if (q.data === undefined) {
    return (
      <div>
        <Skeleton rows={rows} label={label} />
        {q.slow ? <SlowNotice onRetry={q.refetch} /> : null}
      </div>
    );
  }
  return (
    <>
      {q.status === 'error' ? <ErrorState code={(q.errorCode ?? 'unknown') as OmegaErrorCode} params={errorParams({ lastUpdated: q.updatedAt ? new Date(q.updatedAt).toLocaleTimeString() : undefined })} onAction={onAction} detail={`Showing the last numbers we had. ${q.error ?? ''}`} /> : null}
      {q.slow ? <SlowNotice onRetry={q.refetch} /> : null}
      {children(q.data)}
    </>
  );
}

export function SlowNotice({ onRetry }: { onRetry?: () => void }) {
  return (
    <p className="w-note w-note--slow" role="status">
      <Stamp kind="pending" size="sm" /> The network is slow to answer. Still waiting, nothing is shown until it replies.
      {onRetry ? (
        <button type="button" className="om-linkbtn" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </p>
  );
}

/** A printed note row (not a card): micro label + text. */
export function Note({ k, children, tone, testId }: { k: string; children: ReactNode; tone?: 'plain' | 'warn' | 'demo'; testId?: string }) {
  return (
    <p className={cx('w-note', tone && `w-note--${tone}`)} {...(testId ? { 'data-testid': testId } : {})}>
      <span className="om-micro w-note__k">{k}</span> {children}
    </p>
  );
}

/** The raw part of an error (decoded revert, selector, RPC text), shown only when opened. */
export function ErrorDetail({ detail }: { detail?: string | undefined }) {
  if (!detail) return null;
  return (
    <details className="w-errdetail" data-testid="error-detail">
      <summary>Details</summary>
      <code>{detail}</code>
    </details>
  );
}

export function StampFor({ kind, detail }: { kind: StampKind; detail?: string }) {
  return <Stamp kind={kind} size="sm" {...(detail ? { detail } : {})} />;
}

export function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="om-link" href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

export function shortHex(h: string, n = 6): string {
  return h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h;
}

export function fmtTime(ms: number | undefined): string {
  if (!ms) return 'n/a';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtDate(ms: number | undefined): string {
  if (!ms) return 'n/a';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/**
 * A small (?) that explains a word in one or two short lines. Opens on hover, on keyboard focus, and on tap (phones);
 * Escape or a tap elsewhere closes it.
 */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => (document.removeEventListener('pointerdown', away), document.removeEventListener('keydown', esc));
  }, [open]);
  // Keep the bubble on screen: shift it left when it would run past the right edge (phones).
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    el.style.marginLeft = '0px';
    const over = el.getBoundingClientRect().right - (window.innerWidth - 12);
    if (over > 0) el.style.marginLeft = `${-over}px`;
  }, [open]);
  return (
    <span className="w-tip" ref={ref} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button type="button" className="w-tip__btn" aria-label={`What is ${label}?`} aria-expanded={open} aria-describedby={open ? id : undefined} onClick={() => setOpen(true)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}>
        ?
      </button>
      {open ? (
        <span role="tooltip" id={id} className="w-tip__box" ref={box}>
          {children}
        </span>
      ) : null}
    </span>
  );
}
