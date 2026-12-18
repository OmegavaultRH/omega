import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { loadSearch, manifest, type SearchRecord } from '../data.ts';
import { navigate } from '../router.ts';

interface Hit { rec: SearchRecord; score: number }

const terms = (q: string) => q.toLowerCase().split(/[^\p{L}\p{N}$]+/u).filter((t) => t.length > 0);

/** Every term must match somewhere in the record. Title > heading > body; word-prefix beats substring. */
export function searchIndex(index: SearchRecord[], q: string, limit = 10): Hit[] {
  const ts = terms(q);
  if (!ts.length) return [];
  const phrase = q.toLowerCase().trim();
  const hits: Hit[] = [];
  for (const rec of index) {
    const t = rec.t.toLowerCase();
    const h = (rec.h ?? '').toLowerCase();
    const x = rec.x.toLowerCase();
    let score = 0;
    let ok = true;
    for (const term of ts) {
      const wb = new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[$]/g, '\\$')}`, 'u');
      let s = 0;
      if (wb.test(t)) s += 12; else if (t.includes(term)) s += 6;
      if (wb.test(h)) s += 7; else if (h.includes(term)) s += 3;
      if (x.includes(term)) s += Math.min(3, x.split(term).length - 1) + (wb.test(x) ? 1 : 0);
      if (!s) { ok = false; break; }
      score += s;
    }
    if (!ok) continue;
    if (ts.length > 1 && (t.includes(phrase) || h.includes(phrase) || x.includes(phrase))) score += 10;
    if (!rec.h) score += 2; // page intro
    hits.push({ rec, score });
  }
  hits.sort((a, b) => b.score - a.score);
  // At most two hits per page so one long page does not fill the list.
  const per = new Map<string, number>();
  return hits.filter((hh) => { const n = per.get(hh.rec.r) ?? 0; per.set(hh.rec.r, n + 1); return n < 2; }).slice(0, limit);
}

function highlight(text: string, ts: string[]): ReactNode[] {
  if (!ts.length) return [text];
  const re = new RegExp(`(${ts.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part));
}

function snippet(x: string, ts: string[]): string {
  if (!x) return '';
  const lx = x.toLowerCase();
  let at = -1;
  for (const t of ts) { const i = lx.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return x.slice(0, 150) + (x.length > 150 ? '…' : '');
  const start = Math.max(0, at - 50);
  return (start > 0 ? '…' : '') + x.slice(start, start + 170) + (start + 170 < x.length ? '…' : '');
}

const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export function Search() {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [index, setIndex] = useState<SearchRecord[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  const optId = (i: number) => `${listId}-o${i}`;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const slash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target);
      const cmdk = e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey);
      if (slash || cmdk) { e.preventDefault(); input.current?.focus(); input.current?.select(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const ts = useMemo(() => terms(q), [q]);
  const hits = useMemo(() => (index ? searchIndex(index, q) : []), [index, q]);
  useEffect(() => setActive(0), [q]);

  const ensure = () => { if (!index) void loadSearch().then(setIndex); };
  const go = (h: Hit | undefined) => {
    if (!h) return;
    navigate(h.rec.r + (h.rec.a ? '#' + h.rec.a : ''));
    setOpen(false);
    setQ('');
    input.current?.blur();
  };
  const showList = open && q.trim().length > 0;
  const pageCount = Object.keys(manifest.pages).length;

  return (
    <div className="search" ref={box}>
      <label className="om-sr-only" htmlFor={`${listId}-in`}>Search the documentation</label>
      <div className={`search__field${open ? ' is-open' : ''}`}>
        <svg className="search__icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M10 10l4.5 4.5" stroke="currentColor" strokeWidth="1.5" /></svg>
        <input
          ref={input}
          id={`${listId}-in`}
          className="search__input"
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search docs"
          role="combobox"
          aria-expanded={showList}
          aria-controls={`${listId}-list`}
          aria-autocomplete="list"
          aria-activedescendant={showList && hits[active] ? optId(active) : undefined}
          value={q}
          onFocus={() => { ensure(); setOpen(true); }}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => (hits.length ? (a + 1) % hits.length : 0)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (hits.length ? (a - 1 + hits.length) % hits.length : 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); go(hits[active]); }
            else if (e.key === 'Escape') { if (q) setQ(''); else { setOpen(false); input.current?.blur(); } }
          }}
        />
        <kbd className="search__kbd" aria-hidden="true">/</kbd>
      </div>
      <div className="search__panel" hidden={!showList}>
        <p className="search__count om-micro" role="status" aria-live="polite">
          {!showList ? '' : !index ? 'Loading index…' : hits.length ? `${hits.length} result${hits.length === 1 ? '' : 's'} · ${pageCount} pages indexed` : `No results · ${pageCount} pages indexed`}
        </p>
        <ul id={`${listId}-list`} role="listbox" aria-label="Search results" className="search__list">
          {hits.map((h, i) => (
            <li
              key={h.rec.r + (h.rec.a ?? '')}
              id={optId(i)}
              role="option"
              aria-selected={i === active}
              className={`search__opt${i === active ? ' is-active' : ''}`}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => go(h)}
              onPointerMove={() => setActive(i)}
            >
              <span className="search__where">
                <span className="search__page">{highlight(h.rec.t, ts)}</span>
                {h.rec.h ? <span className="search__head"> › {highlight(h.rec.h, ts)}</span> : null}
              </span>
              <span className="search__snip">{highlight(snippet(h.rec.x, ts), ts)}</span>
              <span className="search__route om-data">{h.rec.r}{h.rec.a ? '#' + h.rec.a : ''}</span>
            </li>
          ))}
        </ul>
        {showList ? <p className="search__help om-micro" aria-hidden="true">↑ ↓ select · Enter open · Esc close</p> : null}
      </div>
    </div>
  );
}
