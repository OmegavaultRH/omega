import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from './Dialog.tsx';
import { cx, useStableId } from './util.ts';

export interface Command {
  id: string;
  label: string;
  group?: string;
  /** Printed shortcut, e.g. "S". */
  shortcut?: string;
  keywords?: readonly string[];
  /** Short consequence, e.g. "Opens review. Nothing is signed." */
  hint?: string;
  run: () => void;
  disabled?: boolean;
}

/** Subsequence score (lower is better); -1 = no match. */
export function matchScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const j = t.indexOf(ch, ti);
    if (j < 0) return -1;
    gaps += j - ti;
    ti = j + 1;
  }
  return 100 + gaps;
}

export function filterCommands(cmds: readonly Command[], q: string): Command[] {
  return cmds
    .map((c) => {
      const scores = [c.label, ...(c.keywords ?? []), c.group ?? ''].map((s) => matchScore(q, s)).filter((s) => s >= 0);
      return { c, s: scores.length ? Math.min(...scores) : -1 };
    })
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s)
    .map((x) => x.c);
}

export interface CommandPaletteProps {
  commands: readonly Command[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Bind ⌘K / Ctrl+K on the document. Default true. */
  hotkey?: boolean;
  placeholder?: string;
  inline?: boolean;
}

/** Optional accelerator, never a substitute for visible navigation. */
export function CommandPalette({ commands, open, onOpenChange, hotkey = true, placeholder = 'Type a command or search', inline }: CommandPaletteProps) {
  const id = useStableId('om-cmd');
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useMemo(() => filterCommands(commands, q), [commands, q]);
  useEffect(() => {
    if (!hotkey) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hotkey, open, onOpenChange]);
  useEffect(() => {
    if (open) {
      setQ('');
      setActive(0);
      window.setTimeout(() => input.current?.focus(), 0);
    }
  }, [open]);
  const run = (c: Command | undefined) => {
    if (!c || c.disabled) return;
    onOpenChange(false);
    c.run();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (list.length ? (a + 1) % list.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (list.length ? (a - 1 + list.length) % list.length : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(list[active]);
    }
  };
  let lastGroup: string | undefined;
  return (
    <Dialog open={open} onClose={() => onOpenChange(false)} title="Commands" className="om-cmd" {...(inline ? { inline } : {})}>
      <input
        ref={input}
        className="om-input om-cmd__input"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${id}-list`}
        aria-activedescendant={list[active] ? `${id}-${list[active]!.id}` : undefined}
        aria-autocomplete="list"
        aria-label="Search commands"
        placeholder={placeholder}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <ul className="om-cmd__list" role="listbox" id={`${id}-list`} aria-label="Commands">
        {list.length === 0 ? <li className="om-cmd__empty">No command matches “{q}”.</li> : null}
        {list.map((c, i) => {
          const head = c.group && c.group !== lastGroup ? c.group : undefined;
          lastGroup = c.group;
          return (
            <li key={c.id} role="presentation">
              {head ? (
                <p className="om-cmd__group" aria-hidden="true">
                  {head}
                </p>
              ) : null}
              <div
                id={`${id}-${c.id}`}
                role="option"
                aria-selected={i === active}
                aria-disabled={c.disabled || undefined}
                className={cx('om-cmd__opt', i === active && 'is-active', c.disabled && 'is-disabled')}
                onClick={() => run(c)}
                onMouseMove={() => setActive(i)}
              >
                <span className="om-cmd__label">{c.label}</span>
                {c.hint ? <span className="om-cmd__hint">{c.hint}</span> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
