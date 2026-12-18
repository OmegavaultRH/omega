import { layoutLattice, type CellStyle, type LatticeSegment } from '../core/lattice.ts';
import { formatFixed } from '../core/geometry.ts';
import { Stamp } from './Stamp.tsx';
import { cx, useStableId } from './util.ts';

export interface LatticeProps {
  segments: readonly LatticeSegment[];
  decimals: number;
  symbol: string;
  /** Cells per row. Default 10. */
  columns?: number;
  maxCells?: number;
  /** Force a unit (raw) so two lattices are comparable. */
  unitRaw?: bigint;
  /** Cell size in px. Default 14. */
  cell?: number;
  title?: string;
  demo?: boolean;
  className?: string;
}

const STYLE_WORD: Record<CellStyle, string> = { ink: 'final (inked)', hatch: 'in transit, not final (hatched)', outline: 'ordinary (outlined)', dotted: 'unknown (dotted)' };

/** Unit lattice: countable amounts. Legend "■ = 0.1 ETH" is always printed. */
export function Lattice({ segments, decimals, symbol, columns = 10, maxCells = 60, unitRaw, cell = 14, title, demo, className }: LatticeProps) {
  const L = layoutLattice(segments, decimals, symbol, maxCells, unitRaw);
  const gap = Math.max(2, Math.round(cell * 0.24));
  const step = cell + gap;
  const rows = Math.max(1, Math.ceil(L.cells.length / columns));
  const w = columns * step - gap;
  const h = rows * step - gap;
  const desc = segments.map((s) => `${s.label}: ${formatFixed(s.amountRaw, decimals, Math.min(decimals, 6)).text} ${symbol}, ${STYLE_WORD[s.style]}`).join('. ');
  const pid = useStableId('om-lh');
  return (
    <figure className={cx('om-lattice', className)}>
      {title ? <figcaption className="om-lattice__title">{title}</figcaption> : null}
      <svg className="om-lattice__svg" viewBox={`-1 -1 ${w + 2} ${h + 2}`} width={w + 2} height={h + 2} role="img" aria-label={`${title ? title + '. ' : ''}One cell = ${L.unitLabel}. ${desc}.`}>
        <defs>
          <pattern id={pid} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="4" className="om-hatch-line" />
          </pattern>
        </defs>
        {L.cells.length === 0 ? <rect x="0" y="0" width={cell} height={cell} className="om-lcell om-lcell--dotted" /> : null}
        {L.cells.map((c) => {
          const x = (c.index % columns) * step;
          const y = Math.floor(c.index / columns) * step;
          const cw = cell * c.fill;
          if (c.style === 'ink') return <rect key={c.index} x={x} y={y} width={cw} height={cell} className="om-lcell om-lcell--ink" />;
          if (c.style === 'hatch')
            return (
              <g key={c.index}>
                <rect x={x} y={y} width={cw} height={cell} fill={`url(#${pid})`} />
                <rect x={x + 0.5} y={y + 0.5} width={Math.max(0, cw - 1)} height={cell - 1} className="om-lcell om-lcell--hatch" />
              </g>
            );
          return <rect key={c.index} x={x + 0.5} y={y + 0.5} width={Math.max(0, cw - 1)} height={cell - 1} className={`om-lcell om-lcell--${c.style}`} />;
        })}
      </svg>
      <p className="om-lattice__legend">
        <span className="om-lattice__unit">■ = {L.unitLabel}</span>
        {segments.map((s) => (
          <span key={s.id} className="om-lattice__key">
            <span className={`om-swatch om-cell--${s.style}`} aria-hidden="true" />
            {s.label}
          </span>
        ))}
        {demo ? <Stamp kind="demo" size="sm" /> : null}
      </p>
    </figure>
  );
}
