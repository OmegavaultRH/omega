import type { ReactNode } from 'react';
import { ERROR_SPECS, type OmegaErrorCode, type RecoveryActionId } from '@omega/domain/errors';
import { translate, type MessageKey } from '@omega/domain/i18n';
import { Button } from './Button.tsx';
import { cx } from './util.ts';

export interface EmptyStateProps {
  title?: string;
  body?: ReactNode;
  action?: ReactNode;
  className?: string;
  /** Heading level for the title, to fit the page outline. Default 3. */
  headingLevel?: 2 | 3 | 4;
}

/** An honest empty press: nothing has been printed yet. Never fills the space with sample data. */
export function EmptyState({ title = 'Nothing here yet', body, action, className, headingLevel = 3 }: EmptyStateProps) {
  const H = `h${headingLevel}` as 'h3';
  return (
    <section className={cx('om-empty', className)}>
      <div className="om-empty__bed" aria-hidden="true">
        {Array.from({ length: 12 }, (_, i) => (
          <span key={i} />
        ))}
      </div>
      <H className="om-empty__title">{title}</H>
      {body ? <p className="om-empty__body">{body}</p> : null}
      {action ? <div className="om-empty__act">{action}</div> : null}
    </section>
  );
}

export interface ErrorStateProps {
  code: OmegaErrorCode;
  params?: Record<string, string | number | bigint>;
  onAction: (action: RecoveryActionId) => void;
  /** Technical detail (redacted), shown in a disclosure. */
  detail?: string;
  className?: string;
  /** Recovery actions this app can't offer (for example a fixed RPC on the live web app). */
  hideActions?: readonly RecoveryActionId[];
}

/** Error from the shared taxonomy (@omega/domain ERROR_SPECS). Copy and recovery actions come from the domain. */
export function ErrorState({ code, params = {}, onAction, detail, className, hideActions = [] }: ErrorStateProps) {
  const spec = ERROR_SPECS[code];
  return (
    <section className={cx('om-error', `om-error--${spec.severity}`, className)} role={spec.severity === 'blocking' ? 'alert' : 'status'}>
      <p className="om-micro">{spec.severity === 'blocking' ? 'Stopped' : spec.severity === 'warning' ? 'Attention' : 'Note'} · {code.replace(/_/g, ' ')}</p>
      <h3 className="om-error__title">{translate(spec.titleKey, params)}</h3>
      <p className="om-error__body">{translate(spec.bodyKey, params)}</p>
      <div className="om-error__acts">
        {spec.actions.filter((a) => !hideActions.includes(a)).map((a, i) => (
          <Button key={a} variant={i === 0 ? 'ink' : 'outline'} size="sm" onClick={() => onAction(a)}>
            {translate(`action.${a}` as MessageKey)}
          </Button>
        ))}
      </div>
      {detail ? (
        <details className="om-error__detail">
          <summary>Technical detail</summary>
          <pre>{detail}</pre>
        </details>
      ) : null}
    </section>
  );
}

export interface SkeletonProps {
  /** Number of dotted rows. */
  rows?: number;
  /** What is loading, announced to assistive tech. */
  label: string;
  className?: string;
}

/** Loading = dotted, static outlines (unknown yet). No shimmer. */
export function Skeleton({ rows = 3, label, className }: SkeletonProps) {
  return (
    <div className={cx('om-skeleton', className)} role="status" aria-live="polite" aria-busy="true">
      <span className="om-sr-only">Loading {label}</span>
      <p className="om-micro" aria-hidden="true">
        Reading · {label}
      </p>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="om-skeleton__row" aria-hidden="true">
          <span />
          <span />
        </span>
      ))}
    </div>
  );
}
