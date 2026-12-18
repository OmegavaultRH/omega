import type { ReactNode } from 'react';
import { cx } from './util.ts';

export interface ReceiptProps {
  /** Micro heading, e.g. "RECEIPT · DEPOSIT". */
  title: ReactNode;
  /** Right side of the header: a Stamp. */
  stamp?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Pending receipts are hatched along the edge (never look final). */
  pending?: boolean;
  /** Amber offset shadow when the receipt documents a finding. */
  risk?: boolean;
  className?: string;
  as?: 'section' | 'article' | 'div';
  'aria-label'?: string;
}

/** A printed receipt: raised paper, perforated top and bottom, ruled rows. No motion. */
export function Receipt({ title, stamp, children, footer, pending, risk, className, as: As = 'section', ...rest }: ReceiptProps) {
  return (
    <As className={cx('om-receipt', pending && 'is-pending', risk && 'is-risk', className)} {...rest}>
      <header className="om-receipt__h">
        <span className="om-receipt__title">{title}</span>
        {stamp}
      </header>
      <div className="om-receipt__body">{children}</div>
      {footer ? <footer className="om-receipt__f">{footer}</footer> : null}
    </As>
  );
}
