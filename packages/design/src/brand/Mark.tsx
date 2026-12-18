import { bodyForSize, markLayout, gridForSize, type MarkBody, type MarkGrid } from './mark.ts';

export interface OmegaMarkProps {
  /** Rendered size in px (also picks the 5×5 variant at ≤ 16 px unless `grid` is set). */
  size?: number;
  grid?: MarkGrid;
  body?: MarkBody;
  /** Accessible name. Omit when the mark sits next to the word "Omega" (decorative). */
  title?: string;
  className?: string;
}

export function OmegaMark({ size = 24, grid, body, title, className }: OmegaMarkProps) {
  const g = grid ?? gridForSize(size);
  const L = markLayout(g);
  const tint = g === 5 || (body ?? bodyForSize(size)) === 'tint';
  const a11y = title ? { role: 'img' as const, 'aria-label': title } : { 'aria-hidden': true as const, focusable: false as const };
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} className={['om-mark', className].filter(Boolean).join(' ')} {...a11y}>
      {L.cells.map((c) =>
        c.foot ? (
          <rect key={`${c.col}-${c.row}`} x={c.x} y={c.y} width={L.size} height={L.size} fill="currentColor" />
        ) : tint ? (
          <rect key={`${c.col}-${c.row}`} x={c.x} y={c.y} width={L.size} height={L.size} fill="currentColor" fillOpacity={0.5} />
        ) : (
          <rect
            key={`${c.col}-${c.row}`}
            x={c.x + L.stroke / 2}
            y={c.y + L.stroke / 2}
            width={L.size - L.stroke}
            height={L.size - L.stroke}
            fill="none"
            stroke="currentColor"
            strokeWidth={L.stroke}
          />
        ),
      )}
    </svg>
  );
}

export interface WordmarkProps {
  /** Mark size in px; the word scales with it. */
  size?: number;
  /** Show the small "by HoodLock" label. Default true. */
  byline?: boolean;
  className?: string;
}

/** Lockup: mark + OMEGA (Archivo condensed) + small boxed "by HoodLock". Accessible name: "Omega by HoodLock". */
export function Wordmark({ size = 28, byline = true, className }: WordmarkProps) {
  return (
    <span className={['om-wordmark', className].filter(Boolean).join(' ')} style={{ ['--om-wm' as string]: `${size}px` }} role="img" aria-label={byline ? 'Omega by HoodLock' : 'Omega'}>
      <OmegaMark size={size} />
      <span className="om-wordmark__word" aria-hidden="true">OMEGA</span>
      {byline ? <span className="om-wordmark__by" aria-hidden="true">by HoodLock</span> : null}
    </span>
  );
}
