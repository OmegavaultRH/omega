import type { ReactNode } from 'react';
import { cx, useStableId } from './util.ts';

export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /** Right side of the label row (e.g. "Balance 0.7500 ETH"). */
  aside?: ReactNode;
  id?: string;
  children: (control: FieldControlProps) => ReactNode;
  className?: string;
}

/** Label + control + hint + inline error, wired with ids. Errors are printed words, not just colour. */
export function Field({ label, hint, error, aside, id, children, className }: FieldProps) {
  const cid = useStableId('om-field', id);
  const hintId = hint ? `${cid}-hint` : undefined;
  const errId = error ? `${cid}-err` : undefined;
  const describedBy = [errId, hintId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cx('om-field', error ? 'is-error' : undefined, className)}>
      <div className="om-field__top">
        <label className="om-field__label" htmlFor={cid}>
          {label}
        </label>
        {aside ? <span className="om-field__aside">{aside}</span> : null}
      </div>
      {children({ id: cid, ...(describedBy ? { 'aria-describedby': describedBy } : {}), ...(error ? { 'aria-invalid': true } : {}) })}
      {error ? (
        <p className="om-field__error" id={errId} role="alert">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p className="om-field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface ToggleProps {
  label: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/** Switch with printed ON / OFF (state never by colour or position alone). */
export function Toggle({ label, checked, onChange, description, disabled, className }: ToggleProps) {
  const id = useStableId('om-toggle');
  return (
    <div className={cx('om-toggle', className)}>
      <span className="om-toggle__text">
        <span className="om-toggle__label" id={`${id}-l`}>
          {label}
        </span>
        {description ? (
          <span className="om-toggle__desc" id={`${id}-d`}>
            {description}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-l`}
        aria-describedby={description ? `${id}-d` : undefined}
        disabled={disabled}
        className={cx('om-switch', checked && 'is-on')}
        onClick={() => onChange(!checked)}
      >
        <span className="om-switch__track" aria-hidden="true">
          <span className="om-switch__knob" />
        </span>
        <span className="om-switch__word" aria-hidden="true">
          {checked ? 'ON' : 'OFF'}
        </span>
      </button>
    </div>
  );
}
