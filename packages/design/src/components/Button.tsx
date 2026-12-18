import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cx } from './util.ts';

type Base = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  children: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  /** Keyboard letter printed in a small key cap. */
  kbd?: string;
  /** Trailing arrow (→) for forward actions. */
  arrow?: boolean;
  /** Shows a dashed, hatched "in progress" treatment and sets aria-busy. Never looks done. */
  busy?: boolean;
};

/**
 * Buttons. `ink` = the one primary action; `outline` = secondary; `quiet` = tertiary/inline.
 * `signal` (amber) exists ONLY for acting on a risk finding: it requires the finding number it addresses.
 */
export type ButtonProps =
  | (Base & { variant?: 'ink' | 'outline' | 'quiet'; finding?: never })
  | (Base & { variant: 'signal'; /** Number of the finding this action addresses (①). */ finding: number });

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'outline', size = 'md', kbd, arrow, busy, finding, className, children, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={cx('om-btn', `om-btn--${variant}`, `om-btn--${size}`, busy && 'is-busy', className)}
      aria-busy={busy || undefined}
      {...rest}
    >
      {variant === 'signal' && finding !== undefined ? (
        <span className="om-marker om-marker--sm" aria-label={`Warning ${finding}`}>
          {finding}
        </span>
      ) : null}
      {kbd ? (
        <kbd className="om-kbd" aria-hidden="true">
          {kbd}
        </kbd>
      ) : null}
      <span className="om-btn__label">{children}</span>
      {arrow ? (
        <span className="om-btn__arrow" aria-hidden="true">
          →
        </span>
      ) : null}
    </button>
  );
});
