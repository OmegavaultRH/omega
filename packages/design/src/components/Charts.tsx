import { cx, useStableId } from './util.ts';
import { Stamp } from './Stamp.tsx';

/** Every chart must say where its data came from and how fresh it is. */
export interface ChartProvenance {
  /** e.g. "Omega indexer · Robinhood Chain 4663" */
  source: string;
  /** e.g. "Updated 2 min ago · block 1,284,402" */
  freshness: string;
  demo?: boolean;
}

export interface SparklineProps extends ChartProvenance {
  /** Display values (charts may use numbers; value comparisons elsewhere use bigint). */
  values: readonly number[];
  label: string;
  unit: string;
  /** The last N points are pending / not final: drawn hatched-dashed. */
  pendingTail?: number;
  width?: number;
  height?: number;
  className?: string;
}

/** Smallest of 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10^k that is ≥ n (keeps bars using most of the plot). */
export function niceCeil(n: number): number {
  if (n <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(n)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= n) return m * p;
  return 10 * p;
}

const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toLocaleString('en-US', { maximumFractionDigits: 4 }));

export function Sparkline({ values, label, unit, pendingTail = 0, width = 240, height = 56, source, freshness, demo, className }: SparklineProps) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = 4;
  const x = (i: number) => pad + (i * (width - pad * 2)) / Math.max(1, values.length - 1);
  const y = (v: number) => (max === min ? height / 2 : pad + (1 - (v - min) / (max - min)) * (height - pad * 2));
  const split = Math.max(1, values.length - pendingTail);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const finalPts = pts.slice(0, split).join(' ');
  const pendPts = pts.slice(split - 1).join(' ');
  const last = values[values.length - 1];
  return (
    <figure className={cx('om-chart om-spark', className)}>
      <figcaption className="om-chart__title">
        <span>{label}</span>
        <span className="om-data">
          {last === undefined ? 'Unknown' : `${fmt(last)} ${unit}`}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`${label}, ${values.length} points from ${fmt(values[0] ?? 0)} to ${fmt(last ?? 0)} ${unit}; range ${fmt(min)}–${fmt(max)}.${pendingTail ? ` Last ${pendingTail} not final.` : ''} Source: ${source}. ${freshness}.`}>
        <line x1={pad} x2={width - pad} y1={height - 0.5} y2={height - 0.5} className="om-chart__axis" />
        <polyline points={finalPts} className="om-spark__ink" />
        {pendingTail ? <polyline points={pendPts} className="om-spark__pending" /> : null}
        {last !== undefined ? <rect x={x(values.length - 1) - 2.5} y={y(last) - 2.5} width="5" height="5" className={pendingTail ? 'om-spark__dot is-pending' : 'om-spark__dot'} /> : null}
      </svg>
      <p className="om-chart__axislabels om-data" aria-hidden="true">
        <span>min {fmt(min)}</span>
        <span>max {fmt(max)}</span>
      </p>
      <p className="om-chart__prov">
        {source} · {freshness}
        {demo ? <Stamp kind="demo" size="sm" /> : null}
      </p>
    </figure>
  );
}

export interface Bar {
  label: string;
  value: number;
  /** ink = final, hatch = pending/estimate, outline = projected / not yet. */
  style?: 'ink' | 'hatch' | 'outline';
}

export interface BarChartProps extends ChartProvenance {
  bars: readonly Bar[];
  title: string;
  unit: string;
  /** Y-axis label. */
  yLabel?: string;
  height?: number;
  className?: string;
}

/** Bars in ink (final) and hatch (pending / estimate). Labelled axes, values printed, provenance mandatory. */
export function BarChart({ bars, title, unit, yLabel, height = 160, source, freshness, demo, className }: BarChartProps) {
  const pid = useStableId('om-bh');
  const max = Math.max(0, ...bars.map((b) => b.value));
  const top = niceCeil(max);
  const L = 44;
  const B = 22;
  const W = Math.max(240, bars.length * 44 + L + 8);
  const T = yLabel ? 26 : 14;
  const ih = height - B - T;
  const bw = (W - L - 8) / Math.max(1, bars.length);
  const ticks = [0, 0.5, 1].map((t) => t * top);
  return (
    <figure className={cx('om-chart om-bars', className)}>
      <figcaption className="om-chart__title">
        <span>{title}</span>
        <span className="om-micro">{unit}</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={`${title}. ${bars.map((b) => `${b.label}: ${fmt(b.value)} ${unit}${b.style === 'hatch' ? ' (pending)' : b.style === 'outline' ? ' (projected)' : ''}`).join('; ')}. Source: ${source}. ${freshness}.`}>
        <defs>
          <pattern id={pid} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="5" className="om-hatch-line" />
          </pattern>
        </defs>
        {ticks.map((t) => {
          const yy = T + ih - (t / top) * ih;
          return (
            <g key={t}>
              <line x1={L} x2={W - 4} y1={yy} y2={yy} className={t === 0 ? 'om-chart__axis' : 'om-chart__grid'} />
              <text x={L - 6} y={yy + 3.5} className="om-chart__tick" textAnchor="end">
                {fmt(t)}
              </text>
            </g>
          );
        })}
        {yLabel ? (
          <text x={4} y={11} className="om-chart__tick">
            {yLabel}
          </text>
        ) : null}
        {bars.map((b, i) => {
          const h = (b.value / top) * ih;
          const x0 = L + i * bw + bw * 0.18;
          const w = bw * 0.64;
          const y0 = T + ih - h;
          return (
            <g key={b.label}>
              {b.style === 'hatch' ? (
                <>
                  <rect x={x0} y={y0} width={w} height={h} fill={`url(#${pid})`} />
                  <rect x={x0 + 0.5} y={y0 + 0.5} width={w - 1} height={Math.max(0, h - 1)} className="om-bar--hatch" />
                </>
              ) : b.style === 'outline' ? (
                <rect x={x0 + 0.5} y={y0 + 0.5} width={w - 1} height={Math.max(0, h - 1)} className="om-bar--outline" />
              ) : (
                <rect x={x0} y={y0} width={w} height={h} className="om-bar--ink" />
              )}
              <text x={x0 + w / 2} y={height - 6} className="om-chart__tick" textAnchor="middle">
                {b.label}
              </text>
            </g>
          );
        })}
      </svg>
      <p className="om-chart__legend om-micro" aria-hidden="true">
        <span><span className="om-swatch om-cell--ink" /> Final</span>
        <span><span className="om-swatch om-cell--hatch" /> Pending / estimate</span>
        <span><span className="om-swatch om-cell--outline" /> Projected</span>
      </p>
      <p className="om-chart__prov">
        {source} · {freshness}
        {demo ? <Stamp kind="demo" size="sm" /> : null}
      </p>
    </figure>
  );
}
