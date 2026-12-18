/**
 * Glass UI kit for the extension: icons, grouped list cells, segmented control, bottom sheet, status pill.
 * Plain React + CSS (ext.css); no runtime style injection (extension CSP is style-src 'self').
 */
import { useEffect, useRef, type ReactNode } from 'react';

// ---------------------------------------------------------------------------------------------------- icons
const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
const ICONS: Record<string, ReactNode> = {
  home: <path {...P} d="M3.5 10.5 12 4l8.5 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-4.5v-6h-5v6H5A1.5 1.5 0 0 1 3.5 19z" />,
  swap: <g {...P}><path d="M7 4 3.5 7.5 7 11" /><path d="M3.5 7.5h13" /><path d="M17 13l3.5 3.5L17 20" /><path d="M20.5 16.5h-13" /></g>,
  pay: <g {...P}><path d="M12 19V5" /><path d="M6 11l6-6 6 6" /></g>,
  send: <g {...P}><path d="M5 19 19 5" /><path d="M8 5h11v11" /></g>,
  receive: <g {...P}><path d="M19 5 5 19" /><path d="M16 19H5V8" /></g>,
  privacy: <g {...P}><path d="M12 3.5 19 6v5.5c0 4.3-3 7.7-7 9-4-1.3-7-4.7-7-9V6z" /><path d="M9.5 12a2.5 2.5 0 0 0 5 0" /></g>,
  more: <g {...P}><circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" /><circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none" /></g>,
  bridge: <g {...P}><path d="M2.5 9.5h19" /><path d="M5.5 9.5v9M18.5 9.5v9" /><path d="M5.5 14c2.2-2.6 4.4-3.9 6.5-3.9s4.3 1.3 6.5 3.9" /><path d="M2.5 18.5h19" /></g>,
  eth: <g fill="currentColor"><path d="M12 2.5 6.2 12.1 12 15.5l5.8-3.4z" opacity="0.9" /><path d="M12 16.6 6.2 13.2 12 21.5l5.8-8.3z" opacity="0.65" /></g>,
  vault: <g {...P}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><circle cx="12" cy="12" r="3.2" /><path d="M12 8.8V7.5M12 16.5v-1.3M15.2 12h1.3M7.5 12h1.3" /></g>,
  lock: <g {...P}><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></g>,
  unlock: <g {...P}><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8 10.5V8a4 4 0 0 1 7.6-1.7" /></g>,
  shield: <g {...P}><path d="M12 3.5 19 6v5.5c0 4.3-3 7.7-7 9-4-1.3-7-4.7-7-9V6z" /><path d="m9 12 2.2 2.2L15.5 10" /></g>,
  activity: <g {...P}><path d="M3.5 12h4l2.5-6 4 12 2.5-6h4" /></g>,
  settings: <g {...P}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></g>,
  key: <g {...P}><circle cx="8" cy="15" r="4" /><path d="m11 12 8.5-8.5M16 7l2.5 2.5M14 9l2 2" /></g>,
  backup: <g {...P}><path d="M12 15V4" /><path d="m8 11 4 4 4-4" /><path d="M4.5 15.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5" /></g>,
  link: <g {...P}><path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></g>,
  globe: <g {...P}><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z" /></g>,
  star: <path {...P} d="m12 4 2.4 5 5.4.7-4 3.7 1 5.4L12 16.3 7.2 18.8l1-5.4-4-3.7 5.4-.7z" />,
  flag: <g {...P}><path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" /></g>,
  doc: <g {...P}><path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10.5A.5.5 0 0 1 6.5 20V4a.5.5 0 0 1 .5-.5z" /><path d="M14 3.5V8h4M9.5 13h5M9.5 16.5h5" /></g>,
  wallet: <g {...P}><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3" /><rect x="4" y="7.5" width="16.5" height="12" rx="2.5" /><circle cx="16" cy="13.5" r="1.2" fill="currentColor" stroke="none" /></g>,
  plus: <g {...P}><path d="M12 5v14M5 12h14" /></g>,
  check: <path {...P} d="m5 12.5 4.2 4.2L19 7" />,
  x: <g {...P}><path d="M6 6l12 12M18 6 6 18" /></g>,
  chevron: <path {...P} d="m9 5 7 7-7 7" />,
  back: <path {...P} d="m15 5-7 7 7 7" />,
  sun: <g {...P}><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" /></g>,
  moon: <path {...P} d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" />,
  panel: <g {...P}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M14.5 4.5v15" /></g>,
  expand: <g {...P}><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" /></g>,
  copy: <g {...P}><rect x="8.5" y="8.5" width="11" height="11" rx="2.5" /><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" /></g>,
  eye: <g {...P}><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="3" /></g>,
  phone: <g {...P}><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></g>,
  pen: <g {...P}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="m13.5 6.5 4 4" /></g>,
  alert: <g {...P}><path d="M12 4 21 19.5H3z" /><path d="M12 10v4.5" /><circle cx="12" cy="17" r="0.6" fill="currentColor" /></g>,
  pool: <g {...P}><circle cx="12" cy="12" r="8.5" /><path d="M7 13.5c1.7-1.4 3.3-1.4 5 0s3.3 1.4 5 0" /><path d="M7 10c1.7-1.4 3.3-1.4 5 0s3.3 1.4 5 0" /></g>,
  exit: <g {...P}><path d="M14 4.5h4.5a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H14" /><path d="M10 8l-4 4 4 4M6 12h10" /></g>,
  qr: <g {...P}><rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" /><rect x="4" y="14" width="6" height="6" rx="1" /><path d="M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5z" /></g>,
  search: <g {...P}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></g>,
  gift: <g {...P}><rect x="4" y="9" width="16" height="11" rx="2" /><path d="M3.5 9h17M12 9v11M12 9c-1.5-4-6-4-5-1 .5 1.2 3 1 5 1zM12 9c1.5-4 6-4 5-1-.5 1.2-3 1-5 1z" /></g>,
  spark: <path {...P} d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" />,
};
export type IconName = keyof typeof ICONS;
export function Icon({ name, size = 22, className }: { name: string; size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" className={className}>
      {ICONS[name] ?? null}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------------- grouped list
export function Group({ title, children, testId }: { title?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <>
      {title ? <h2 className="g-group__title">{title}</h2> : null}
      <div className="g-group" data-testid={testId}>{children}</div>
    </>
  );
}

export function Cell({ icon, ink, title, sub, end, onClick, chevron = true, testId, disabled, iconNode }: { icon?: string; iconNode?: ReactNode; ink?: boolean; title: ReactNode; sub?: ReactNode; end?: ReactNode; onClick?: () => void; chevron?: boolean; testId?: string; disabled?: boolean }) {
  return (
    <button type="button" className="g-cell" onClick={onClick} data-testid={testId} disabled={disabled}>
      {iconNode ?? (icon ? <span className={`g-cell__ic ${ink ? 'g-cell__ic--ink' : ''}`}><Icon name={icon} /></span> : <span />)}
      <span className="g-cell__t">
        <b>{title}</b>
        {sub ? <small>{sub}</small> : null}
      </span>
      <span className="g-cell__end">
        {end}
        {chevron && onClick ? <Icon name="chevron" size={14} className="g-chev" /> : null}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------------------------------- segmented control
export function Segmented<T extends string>({ value, options, onChange, label, testId }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label: string; testId?: string }) {
  return (
    <div className="g-seg" role="radiogroup" aria-label={label} data-testid={testId}>
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className="g-seg__b" onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- bottom sheet
/** Native <dialog> bottom sheet: focus trap, Escape and the backdrop close it; springs up from the bottom. */
export function Sheet({ open, onClose, title, children, testId }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; testId?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="g-sheet"
      data-testid={testId}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open ? (
        <div className="g-sheet__inner">
          <div className="g-sheet__h">
            <h2 className="g-sheet__title">{title}</h2>
            <button type="button" className="g-sheet__x" onClick={onClose} aria-label="Close">
              <Icon name="x" size={16} />
            </button>
          </div>
          <div className="g-sheet__body">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

// ---------------------------------------------------------------------------------------------------- misc
export function Done({ title, children, wait }: { title: ReactNode; children?: ReactNode; wait?: boolean }) {
  return (
    <div className="g-done" role="status">
      <span className={`g-done__ic ${wait ? 'g-done__ic--wait' : ''}`}>
        <Icon name={wait ? 'activity' : 'check'} />
      </span>
      <b className="g-h2">{title}</b>
      {children}
    </div>
  );
}

export function copyText(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

export function short(a: string | undefined, n = 4): string {
  return a ? `${a.slice(0, 2 + n)}…${a.slice(-n)}` : '';
}

/** A tiny deterministic avatar from an address (4×4 mirrored blocks), drawn in currentColor. */
export function Avatar({ address, size = 32 }: { address: string; size?: number }) {
  const h = address.toLowerCase().replace(/^0x/, '');
  const cells: [number, number][] = [];
  for (let i = 0; i < 12; i++) {
    const on = parseInt(h[i] ?? '0', 16) % 2 === 0;
    const x = i % 3;
    const y = Math.floor(i / 3);
    if (on) {
      cells.push([x, y]);
      if (x < 2) cells.push([4 - x, y]);
    }
  }
  return (
    <svg viewBox="-1 -1 7 6" width={size * 0.62} height={size * 0.62} aria-hidden="true">
      {cells.map(([x, y], i) => (
        <rect key={i} x={x} y={y} width="1.02" height="1.02" fill="currentColor" />
      ))}
    </svg>
  );
}

/** Empty state: an icon, one plain sentence, and (optionally) the next thing to do. */
export function Empty({ icon, children, action, testId }: { icon: string; children: ReactNode; action?: ReactNode; testId?: string }) {
  return (
    <div className="x-emptyst" data-testid={testId}>
      <span className="x-emptyst__ic" aria-hidden="true"><Icon name={icon} size={20} /></span>
      <p>{children}</p>
      {action ? <div className="x-emptyst__act">{action}</div> : null}
    </div>
  );
}
