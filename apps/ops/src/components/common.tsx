import type { ReactNode } from 'react';
import type { Remote } from '../api.ts';
import type { Health } from '../types.ts';

/** Health is shown with a shape + a printed word, never colour alone. */
const MARK: Record<Health, string> = { ok: '■', degraded: '◧', down: '□', unknown: '?' };

export function HealthMark({ h }: { h: Health | null | undefined }) {
  const v: Health = h ?? 'unknown';
  return (
    <span className={`health health-${v}`}>
      <span aria-hidden="true">{MARK[v]}</span> {v}
    </span>
  );
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="mono">{children}</span>;
}

export function Dash({ v }: { v: string | number | null | undefined }) {
  return v === null || v === undefined || v === '' ? <span className="muted">—</span> : <Mono>{String(v)}</Mono>;
}

/** Renders loading / unreachable / error states with the URL tried; children only on real data. */
export function RemoteView<T>({ r, children }: { r: Remote<T>; children: (data: T) => ReactNode }) {
  if (r.state === 'loading') return <p className="muted" role="status">Loading <Mono>{r.url}</Mono>…</p>;
  if (r.state === 'unreachable')
    return (
      <p className="unreachable" role="status">
        <strong>Unreachable.</strong> Tried <Mono>{r.url}</Mono> ({r.message}). No data is shown instead.
      </p>
    );
  if (r.state === 'error')
    return (
      <p className="unreachable" role="status">
        <strong>Error {r.status}.</strong> <Mono>{r.url}</Mono>: {r.message}
      </p>
    );
  return (
    <>
      {children(r.data)}
      <p className="provenance">
        Source <Mono>{r.url}</Mono> · fetched <Mono>{r.fetchedAt}</Mono>
      </p>
    </>
  );
}

export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="section">
      <h2 id={`${id}-h`}>{title}</h2>
      {children}
    </section>
  );
}

export function Empty({ text }: { text: string }) {
  return <p className="muted">{text}</p>;
}
