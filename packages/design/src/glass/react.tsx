/**
 * Omega Glass React parts (DOM). React Native: use ./tokens.ts + ./mark.ts with react-native-svg instead.
 * Styles: import '@omega/design/glass.css' once at the app root.
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from 'react';
import { OMEGA_MARK_ORDER, OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX, OMEGA_MARK_ASPECT } from './mark.ts';

// ---------------------------------------------------------------------------------------------------- mark
export interface OmegaMarkProps {
  size?: number;
  title?: string;
  /** Blocks fly in on a stagger (once, on mount). */
  assemble?: boolean;
  /** Blocks breathe in sequence: an indeterminate "working" state. */
  breathe?: boolean;
  className?: string;
}

export function OmegaMark({ size = 28, title, assemble, breathe, className }: OmegaMarkProps) {
  const cls = ['g-logo', assemble ? 'g-mark--assemble' : '', breathe ? 'g-mark--breathe' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <svg
      className={cls}
      viewBox={OMEGA_MARK_VIEWBOX}
      width={size}
      height={Math.round(size / OMEGA_MARK_ASPECT)}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <g fill="currentColor" transform={OMEGA_MARK_TRANSFORM}>
        {OMEGA_MARK_PATHS.map((d, i) => (
          <path key={i} d={d} style={assemble || breathe ? ({ '--o': OMEGA_MARK_ORDER[i]!.toFixed(3) } as CSSProperties) : undefined} />
        ))}
      </g>
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------------- backdrop
const motionOff = () =>
  typeof window === 'undefined' ||
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
  document.documentElement.dataset.motion === 'off';

/**
 * The ambient field behind every glass layer: soft light pools, a fine grid, and the Ω watermark (aria-hidden, pointer
 * events off). The watermark leans a few px toward the pointer; nothing moves with reduced motion.
 */
export function GlassBackdrop({ mark = true, grid = true, centered = false }: { mark?: boolean; grid?: boolean; centered?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mark || motionOff()) return;
    let raf = 0;
    let x = 0;
    let y = 0;
    const onMove = (e: PointerEvent) => {
      x = (e.clientX / window.innerWidth) * 2 - 1;
      y = (e.clientY / window.innerHeight) * 2 - 1;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        ref.current?.style.setProperty('--g-mx', (-x).toFixed(3));
        ref.current?.style.setProperty('--g-my', (-y).toFixed(3));
      });
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [mark]);
  return (
    <div className={`g-field${centered ? ' g-field--center' : ''}`} aria-hidden="true">
      {grid ? <div className="g-field__grid" /> : null}
      {mark ? (
        <div className="g-field__mark" ref={ref}>
          <svg viewBox={OMEGA_MARK_VIEWBOX} preserveAspectRatio="xMidYMid meet">
            <g fill="currentColor" transform={OMEGA_MARK_TRANSFORM}>
              {OMEGA_MARK_PATHS.map((d, i) => <path key={i} d={d} />)}
            </g>
          </svg>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- live states
export function Pulse({ tone = 'live', label }: { tone?: 'live' | 'good'; label?: string }) {
  return <span className={`g-pulse${tone === 'good' ? ' g-pulse--good' : ''}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

/** One block per confirmation; the next one breathes while waiting. Always pair with a text label. */
export function ConfirmTicks({ have, need, tone }: { have: number; need: number; tone?: 'good' }) {
  const n = Math.max(1, Math.min(need, 12));
  return (
    <span className={`g-ticks${tone === 'good' ? ' g-ticks--good' : ''}`} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <i key={i} className={i < have ? 'is-on' : i === have ? 'is-next' : ''} style={i < have ? { animationDelay: `${i * 60}ms` } : undefined} />
      ))}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------- chart
export interface ChartPoint {
  t: number;
  v: number;
}

/** Smooth (monotone-ish Catmull-Rom → cubic Bézier) path through points in a W×H box. */
function smoothPath(p: [number, number][]): string {
  if (p.length === 0) return '';
  if (p.length === 1) return `M${p[0]![0]},${p[0]![1]}`;
  let d = `M${p[0]![0].toFixed(2)},${p[0]![1].toFixed(2)}`;
  for (let i = 0; i < p.length - 1; i++) {
    const p0 = p[i - 1] ?? p[i]!;
    const p1 = p[i]!;
    const p2 = p[i + 1]!;
    const p3 = p[i + 2] ?? p2;
    const t = 0.18;
    const c1y = Math.min(Math.max(p1[1] + (p2[1] - p0[1]) * t, Math.min(p1[1], p2[1])), Math.max(p1[1], p2[1]));
    const c2y = Math.min(Math.max(p2[1] - (p3[1] - p1[1]) * t, Math.min(p1[1], p2[1])), Math.max(p1[1], p2[1]));
    const c1x = p1[0] + (p2[0] - p0[0]) * t;
    const c2x = p2[0] - (p3[0] - p1[0]) * t;
    d += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`;
  }
  return d;
}

export interface AreaChartProps {
  points: ChartPoint[];
  height?: number;
  /** Format a value for the scrub tooltip and the accessible summary. */
  format?: (v: number) => string;
  formatTime?: (t: number) => string;
  /** Called while scrubbing (null on leave) so a hero number can follow the finger. */
  onScrub?: (p: ChartPoint | null) => void;
  label: string;
  testId?: string;
  /** The value axis spans at least this fraction of the largest value, so tiny moves don't look like big swings. */
  minRelRange?: number;
}

/**
 * Minimal, precise area chart: hairline baseline, smooth line that draws in once, gradient area, and a scrub cursor
 * (pointer or arrow keys). Values never get invented: fewer than 2 points renders nothing.
 */
export function AreaChart({ points, minRelRange = 0.005, height = 64, format = (v) => String(v), formatTime = (t) => new Date(t).toLocaleString(), onScrub, label, testId }: AreaChartProps) {
  const id = useId().replace(/:/g, '');
  const W = 300;
  const H = height;
  const [hover, setHover] = useState<number | null>(null);
  const geo = useMemo(() => {
    if (points.length < 2) return null;
    const t0 = points[0]!.t;
    const t1 = points[points.length - 1]!.t;
    let lo = Math.min(...points.map((p) => p.v));
    let hi = Math.max(...points.map((p) => p.v));
    const need = Math.max(Math.abs(hi), Math.abs(lo)) * minRelRange || 1;
    if (hi - lo < need) {
      const mid = (hi + lo) / 2;
      hi = mid + need / 2;
      lo = mid - need / 2;
    }
    const pad = 6;
    const xy = points.map((p) => [((p.t - t0) / Math.max(1, t1 - t0)) * W, pad + (1 - (p.v - lo) / (hi - lo)) * (H - pad * 2)] as [number, number]);
    const line = smoothPath(xy);
    return { xy, line, area: `${line} L${W},${H} L0,${H} Z` };
  }, [points, H, minRelRange]);
  if (!geo) return null;
  const pick = (clientX: number, el: Element) => {
    const r = el.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 1; i < geo.xy.length; i++) if (Math.abs(geo.xy[i]![0] - x) < Math.abs(geo.xy[best]![0] - x)) best = i;
    return best;
  };
  const set = (i: number | null) => {
    setHover(i);
    onScrub?.(i === null ? null : points[i]!);
  };
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const h = hover !== null ? geo.xy[hover]! : null;
  return (
    <div
      className="g-chart"
      style={{ height }}
      data-testid={testId}
      role="img"
      aria-label={`${label}: from ${format(first.v)} to ${format(last.v)}, ${formatTime(first.t)} to ${formatTime(last.t)}`}
      tabIndex={0}
      onPointerMove={(e: RPointerEvent<HTMLDivElement>) => set(pick(e.clientX, e.currentTarget))}
      onPointerLeave={() => set(null)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') set(Math.max(0, (hover ?? points.length) - 1));
        else if (e.key === 'ArrowRight') set(Math.min(points.length - 1, (hover ?? -1) + 1));
        else if (e.key === 'Escape') set(null);
      }}
      onBlur={() => set(null)}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={`ga${id}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--g-chart-fill-top)" />
            <stop offset="1" stopColor="var(--g-chart-fill-bottom)" />
          </linearGradient>
        </defs>
        <line className="g-chart__base" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
        <path className="g-chart__area" d={geo.area} fill={`url(#ga${id})`} />
        <path className="g-chart__line g-chart__draw" d={geo.line} pathLength={1} />
        {h ? (
          <>
            <line className="g-chart__cross" x1={h[0]} x2={h[0]} y1="0" y2={H} />
            <circle className="g-chart__dot" cx={h[0]} cy={h[1]} r="3.5" />
          </>
        ) : null}
      </svg>
      {hover !== null && h ? (
        <span className="g-chart__tip" style={{ left: `${Math.min(88, Math.max(12, (h[0] / W) * 100))}%` }}>
          {format(points[hover]!.v)} · {formatTime(points[hover]!.t)}
        </span>
      ) : null}
    </div>
  );
}
