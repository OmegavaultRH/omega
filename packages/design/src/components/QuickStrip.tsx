import { useEffect } from 'react';
import { cx, isTypingTarget } from './util.ts';

export interface QuickItem {
  id: string;
  label: string;
  /** Single letter shortcut, printed in a key cap. */
  key: string;
}

export const DEFAULT_QUICK: readonly QuickItem[] = [
  { id: 'send', label: 'Send', key: 'S' },
  { id: 'receive', label: 'Receive', key: 'R' },
  { id: 'swap', label: 'Swap', key: 'W' },
  { id: 'security', label: 'Security', key: 'X' },
];

export interface QuickStripProps {
  onAction: (id: string) => void;
  items?: readonly QuickItem[];
  /** Item id carrying an open finding (amber + marker number). */
  riskId?: string;
  riskNumber?: number;
  /** Listen for the letter keys on the document (ignored while typing or with modifiers). Default true. */
  globalShortcuts?: boolean;
  className?: string;
}

/**
 * Perforated ticket strip. Always visible, no gesture or animation needed, never a 4-square grid.
 */
export function QuickStrip({ onAction, items = DEFAULT_QUICK, riskId, riskNumber, globalShortcuts = true, className }: QuickStripProps) {
  useEffect(() => {
    if (!globalShortcuts) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      if (document.querySelector('dialog[open]')) return;
      const it = items.find((i) => i.key.toLowerCase() === e.key.toLowerCase());
      if (it) {
        e.preventDefault();
        onAction(it.id);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [globalShortcuts, items, onAction]);

  return (
    <nav className={cx('om-strip', className)} aria-label="Quick actions">
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          className={cx('om-strip__btn', it.id === riskId && 'is-risk')}
          onClick={() => onAction(it.id)}
          aria-keyshortcuts={it.key}
        >
          <kbd className="om-kbd" aria-hidden="true">
            {it.key}
          </kbd>
          <span className="om-strip__label">{it.label}</span>
          {it.id === riskId && riskNumber !== undefined ? (
            <span className="om-marker om-marker--sm" aria-label={`, warning ${riskNumber}`}>
              {riskNumber}
            </span>
          ) : null}
        </button>
      ))}
    </nav>
  );
}
