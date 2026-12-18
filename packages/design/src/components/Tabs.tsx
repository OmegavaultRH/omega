import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx, useStableId } from './util.ts';

export interface TabItem {
  id: string;
  label: string;
  /** Marker number when this tab carries an open finding (tab turns amber). */
  finding?: number;
  disabled?: boolean;
}

export interface TabsProps {
  items: readonly TabItem[];
  value: string;
  onChange: (id: string) => void;
  /** Print 01, 02 … above labels (index-tab style). Default true. */
  numbered?: boolean;
  label: string;
  /** Panel content for the selected tab. */
  children?: ReactNode;
  className?: string;
}

/** Index tabs cut into the top edge of the panel (from C). Arrow keys / Home / End move and select. */
export function Tabs({ items, value, onChange, numbered = true, label, children, className }: TabsProps) {
  const base = useStableId('om-tabs');
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = items.map((t, i) => (t.disabled ? -1 : i)).filter((i) => i >= 0);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = items.findIndex((t) => t.id === value);
    const pos = enabled.indexOf(cur);
    let next = -1;
    if (e.key === 'ArrowRight') next = enabled[(pos + 1) % enabled.length]!;
    else if (e.key === 'ArrowLeft') next = enabled[(pos - 1 + enabled.length) % enabled.length]!;
    else if (e.key === 'Home') next = enabled[0]!;
    else if (e.key === 'End') next = enabled[enabled.length - 1]!;
    if (next >= 0) {
      e.preventDefault();
      onChange(items[next]!.id);
      refs.current[next]?.focus();
    }
  };
  return (
    <div className={cx('om-tabs', className)}>
      <div className="om-tabs__list" role="tablist" aria-label={label} onKeyDown={onKey}>
        {items.map((t, i) => {
          const sel = t.id === value;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${base}-t-${t.id}`}
              aria-selected={sel}
              aria-controls={`${base}-p`}
              tabIndex={sel ? 0 : -1}
              disabled={t.disabled}
              className={cx('om-tab', sel && 'is-selected', t.finding !== undefined && 'is-risk')}
              onClick={() => onChange(t.id)}
            >
              {numbered ? <span className="om-tab__n">{String(i + 1).padStart(2, '0')}</span> : null}
              <span className="om-tab__l">
                {t.label}
                {t.finding !== undefined ? <span className="om-tab__marker" aria-label={`, finding ${t.finding}`}> {t.finding}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      <div className="om-tabs__panel" role="tabpanel" id={`${base}-p`} aria-labelledby={`${base}-t-${value}`} tabIndex={0}>
        {children}
      </div>
    </div>
  );
}
