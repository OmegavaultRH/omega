import type { ReactNode } from 'react';
import { cx } from './util.ts';

export interface RowProps {
  label: ReactNode;
  value: ReactNode;
  /** Value is data (amount, hash, block, time): mono, tabular. Default true. */
  data?: boolean;
  hint?: ReactNode;
  /** Trailing element (stamp, link, button). */
  end?: ReactNode;
  /** Visual emphasis for a missing / unknown value (dotted rule). */
  unknown?: boolean;
  className?: string;
}

/** One printed row: label (micro mono) · value. Use inside <RuledList>. Renders dt/dd. */
export function Row({ label, value, data = true, hint, end, unknown, className }: RowProps) {
  return (
    <div className={cx('om-row', unknown && 'is-unknown', className)}>
      <dt className="om-row__label">{label}</dt>
      <dd className={cx('om-row__value', data && 'om-data')}>
        {value}
        {hint ? <span className="om-row__hint">{hint}</span> : null}
      </dd>
      {end ? <dd className="om-row__end">{end}</dd> : null}
    </div>
  );
}

export interface RuledListProps {
  children: ReactNode;
  /** Rule style between rows. Default dashed (printed). */
  rule?: 'dashed' | 'solid';
  dense?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function RuledList({ children, rule = 'dashed', dense, className, ...rest }: RuledListProps) {
  return (
    <dl className={cx('om-ruled', `om-ruled--${rule}`, dense && 'om-ruled--dense', className)} {...rest}>
      {children}
    </dl>
  );
}
