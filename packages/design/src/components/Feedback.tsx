import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Stamp, type StampKind } from './Stamp.tsx';
import { cx } from './util.ts';

type Politeness = 'polite' | 'assertive';
interface Toast {
  id: number;
  title: string;
  body?: string;
  stamp?: StampKind;
  /** ms; 0 = stays until dismissed. Default 6000; errors should pass 0. */
  timeout?: number;
  /** A toast with the same key replaces the earlier one in place (e.g. "Sent" → "Confirmed" for one transaction). */
  key?: string;
  /** Bumped when a keyed toast is updated in place. */
  rev?: number;
}
interface FeedbackCtx {
  announce: (message: string, politeness?: Politeness) => void;
  toast: (t: Omit<Toast, 'id'>) => void;
}

const Ctx = createContext<FeedbackCtx | null>(null);

/**
 * Live regions + toasts. `announce` speaks without showing anything (Core pulse, copy confirmation); `toast`
 * shows a printed slip AND announces it. Toasts never claim success for something that is not final.
 */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [polite, setPolite] = useState('');
  const [assertive, setAssertive] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const announce = useCallback((m: string, p: Politeness = 'polite') => {
    const set = p === 'assertive' ? setAssertive : setPolite;
    set('');
    // Re-set on the next tick so identical consecutive messages are spoken again.
    window.setTimeout(() => set(m), 30);
  }, []);
  const toast = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++seq.current;
      setToasts((xs) => {
        // Same key: update the slip in place (keeps its place and id, so it changes instead of popping in again).
        const at = t.key ? xs.findIndex((x) => x.key === t.key) : -1;
        if (at >= 0) return xs.map((x, i) => (i === at ? { ...t, id: x.id, rev: (x.rev ?? 0) + 1 } : x));
        return [...xs.slice(-2), { ...t, id }];
      });
      announce(t.body ? `${t.title}. ${t.body}` : t.title);
    },
    [announce],
  );
  const value = useMemo(() => ({ announce, toast }), [announce, toast]);
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="om-sr-only" aria-live="polite" aria-atomic="true">
        {polite}
      </div>
      <div className="om-sr-only" aria-live="assertive" aria-atomic="true">
        {assertive}
      </div>
      <ToastStack toasts={toasts} onDismiss={(id) => setToasts((xs) => xs.filter((x) => x.id !== id))} />
    </Ctx.Provider>
  );
}

export function useFeedback(): FeedbackCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useFeedback must be used inside <FeedbackProvider>');
  return c;
}

/** Announce without a provider (falls back to a no-op). */
export function useAnnounce(): (m: string, p?: Politeness) => void {
  const c = useContext(Ctx);
  return c?.announce ?? (() => {});
}

/** Dashes read as clutter in a short slip: "Sent — confirming" becomes "Sent, confirming". */
const plain = (x: string) => x.replace(/\s+[—–]\s+/g, ', ').replace(/\s*[—–]\s*/g, ', ');

type Tone = 'good' | 'pending' | 'bad' | 'info';
const toneOf = (k?: StampKind): Tone => (k === 'final' ? 'good' : k === 'pending' ? 'pending' : k === 'unknown' || k === 'blocked' || k === 'stale' ? 'bad' : 'info');
const LABEL: Record<Tone, string> = { good: 'Confirmed', pending: 'In progress', bad: 'Needs attention', info: 'Notice' };

function ToneIcon({ tone }: { tone: Tone }) {
  if (tone === 'pending') return <span className="om-toast__spin" aria-hidden="true" />;
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      {tone === 'good' ? <path className="om-toast__draw" d="M5 12.5l4.5 4.5L19 7.5" /> : tone === 'bad' ? <path d="M12 7v6M12 17h.01" /> : <path d="M12 11v6M12 7h.01" />}
    </svg>
  );
}

const LEAVE_MS = 280;

function ToastItem({ t, onDismiss }: { t: Toast; onDismiss: () => void }) {
  // The timer starts once per toast: a parent re-render (a new onDismiss closure) must not restart it.
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const [leaving, setLeaving] = useState(false);
  const [paused, setPaused] = useState(false);
  const close = useCallback(() => {
    setLeaving(true);
    window.setTimeout(() => dismiss.current(), LEAVE_MS);
  }, []);
  const ms = t.timeout ?? 6000;
  useEffect(() => {
    if (ms <= 0 || paused) return;
    const id = window.setTimeout(close, ms);
    return () => window.clearTimeout(id);
    // a keyed update (rev) restarts the timer, so "Confirmed" stays on screen for its full time
  }, [t.id, t.rev, ms, paused, close]);
  const tone = toneOf(t.stamp);
  const title = plain(t.title);
  return (
    <div
      className={cx('om-toast', `om-toast--${tone}`, leaving && 'is-leaving')}
      role={tone === 'bad' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      data-tone={tone}
    >
      <span className="om-toast__ic" key={`ic-${t.rev ?? 0}`}>
        <ToneIcon tone={tone} />
      </span>
      <div className="om-toast__text" key={`tx-${t.rev ?? 0}`}>
        {t.stamp ? <small className="om-toast__label">{LABEL[tone]}</small> : null}
        <b>{title}</b>
        {t.body ? <span>{plain(t.body)}</span> : null}
      </div>
      <button type="button" className="om-toast__x" onClick={close} aria-label={`Dismiss: ${title}`}>
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
      {ms > 0 ? <span className={cx('om-toast__time', paused && 'is-paused')} key={`tm-${t.rev ?? 0}`} style={{ animationDuration: `${ms}ms` }} aria-hidden="true" /> : null}
    </div>
  );
}

export function ToastStack({ toasts, onDismiss, inline }: { toasts: readonly Toast[]; onDismiss: (id: number) => void; inline?: boolean }) {
  return (
    <div className={cx('om-toasts', inline && 'is-inline')}>
      {toasts.map((t) => (
        <ToastItem key={t.id} t={t} onDismiss={() => onDismiss(t.id)} />
      ))}
    </div>
  );
}
