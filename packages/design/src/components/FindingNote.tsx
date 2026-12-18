import type { ReactNode } from 'react';
import { Button } from './Button.tsx';
import { cx } from './util.ts';

/** Sets hex runs (0x + 6 or more hex digits) in the data face so they never squash in proportional type. */
export function withMonoHex(text: ReactNode): ReactNode {
  if (typeof text !== 'string') return text;
  const parts = text.split(/(0x[0-9a-fA-F]{6,})/);
  if (parts.length === 1) return text;
  return parts.map((p, i) => (i % 2 === 1 ? <span key={i} className="om-data om-break">{p}</span> : p));
}

export type Evidence = 'confirmed' | 'heuristic' | 'unknown';

export interface FindingAction {
  label: string;
  onClick: () => void;
  /** 'primary' renders the amber signal button (acts on this finding). */
  kind?: 'primary' | 'secondary';
  /** Printed under the actions, e.g. "Revoking needs a wallet signature." */
}

export interface FindingNoteProps {
  /** Marker number, matches the Core marker and the tape. */
  n: number;
  /** What was detected, plainly. */
  title: string;
  severity: 'info' | 'warning' | 'high';
  /** Evidence items, each labelled confirmed / heuristic / unknown. */
  evidence: readonly { kind: Evidence; text: string }[];
  /** Where this came from and when ("Allowance scan · 14:05 · block 1,284,402"). */
  source?: string;
  actions?: readonly FindingAction[];
  /** Printed caveat under the actions. */
  note?: string;
  /** Informational findings may be dismissed; warnings and high cannot. */
  onDismiss?: () => void;
  children?: ReactNode;
  className?: string;
}

const EVIDENCE_WORD: Record<Evidence, string> = { confirmed: 'We checked this', heuristic: 'Our best guess', unknown: "We don't know" };

/** A numbered finding: amber marker, exact detection, evidence split by kind, concrete actions. */
export function FindingNote({ n, title, severity, evidence, source, actions = [], note, onDismiss, children, className }: FindingNoteProps) {
  const headingId = `om-finding-${n}`;
  return (
    <section className={cx('om-finding', `om-finding--${severity}`, className)} aria-labelledby={headingId}>
      <header className="om-finding__h">
        <span className="om-marker" aria-hidden="true">
          {n}
        </span>
        <div>
          <p className="om-micro">
            Warning {String(n).padStart(2, '0')} · {severity === 'high' ? 'High risk' : severity === 'warning' ? 'Please check' : 'For your information'}
          </p>
          <h3 className="om-finding__title" id={headingId}>
            {withMonoHex(title)}
          </h3>
        </div>
      </header>
      <ul className="om-finding__ev">
        {evidence.map((e, i) => (
          <li key={i} className={`is-${e.kind}`}>
            <span className={cx('om-ev', `om-ev--${e.kind}`)}>{EVIDENCE_WORD[e.kind]}</span>
            <span>{withMonoHex(e.text)}</span>
          </li>
        ))}
      </ul>
      {children}
      {source ? <p className="om-finding__src om-data">{source}</p> : null}
      {actions.length || onDismiss ? (
        <div className="om-finding__acts">
          {actions.map((a) =>
            a.kind === 'primary' ? (
              <Button key={a.label} variant="signal" finding={n} onClick={a.onClick} arrow>
                {a.label}
              </Button>
            ) : (
              <Button key={a.label} variant="outline" onClick={a.onClick}>
                {a.label}
              </Button>
            ),
          )}
          {onDismiss && severity === 'info' ? (
            <Button variant="quiet" onClick={onDismiss}>
              Dismiss
            </Button>
          ) : null}
        </div>
      ) : null}
      {note ? <p className="om-finding__note">{note}</p> : null}
    </section>
  );
}
