/**
 * The Omega mark, drawn on the lattice. Framework-free (strings + cell data) so mobile and the icon script use the
 * same master. 7×7: the omega is drawn in open (outlined) cells; the two feet are the ONLY inked cells — the
 * mark stands on what is final. 5×5 simplified variant for ≤ 16 px, where outlines cannot resolve: body cells
 * are printed as a 50 % tint, feet stay solid ink. The same tint is used for the 7×7 below 40 px.
 */

export type MarkCell = { col: number; row: number; foot: boolean };

const MARK_7 = [
  '..###..',
  '.#...#.',
  '#.....#',
  '#.....#',
  '#.....#',
  '.#...#.',
  'FF...FF',
];
const MARK_5 = [
  '.###.',
  '#...#',
  '#...#',
  '.#.#.',
  'FF.FF',
];

function cells(rows: readonly string[]): MarkCell[] {
  const out: MarkCell[] = [];
  rows.forEach((r, row) => [...r].forEach((ch, col) => ch !== '.' && out.push({ col, row, foot: ch === 'F' })));
  return out;
}

export const markCells = { 7: cells(MARK_7), 5: cells(MARK_5) } as const;
export type MarkGrid = keyof typeof markCells;

export interface MarkSvgOptions {
  grid?: MarkGrid;
  /** Ink colour (default currentColor). */
  ink?: string;
  /** Optional background tile colour; omitted = transparent. */
  background?: string;
  /** Accessible title; omitted = decorative (aria-hidden). */
  title?: string;
  /** Padding around the lattice in cell units (default 1 for 7×7, 0.6 for 5×5). */
  padding?: number;
  /** Body cells: open outlines (≥ 40 px) or a 50 % tint (small sizes, where hairlines cannot resolve). */
  body?: MarkBody;
}

export type MarkBody = 'outline' | 'tint';
/** Body style for a rendered pixel size. Feet are always solid ink. */
export const bodyForSize = (px: number): MarkBody => (px < 40 ? 'tint' : 'outline');

/** Geometry shared by the string builder and the React component. viewBox is 0 0 100 100. */
export function markLayout(grid: MarkGrid, padding?: number) {
  const n = grid;
  const pad = padding ?? (grid === 7 ? 1 : 0.6);
  const step = 100 / (n + pad * 2);
  const gap = grid === 7 ? step * 0.16 : step * 0.12;
  const size = step - gap;
  const stroke = grid === 7 ? Math.max(1.6, size * 0.16) : 0;
  return {
    step,
    size,
    stroke,
    cells: markCells[grid].map((c) => ({ ...c, x: (pad + c.col) * step + gap / 2, y: (pad + c.row) * step + gap / 2 })),
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function markSvg(opts: MarkSvgOptions = {}): string {
  const grid = opts.grid ?? 7;
  const ink = opts.ink ?? 'currentColor';
  const L = markLayout(grid, opts.padding);
  const bodyStyle = opts.body ?? 'outline';
  const a11y = opts.title ? `role="img" aria-label="${opts.title.replace(/"/g, '&quot;')}"` : 'aria-hidden="true" focusable="false"';
  const bg = opts.background ? `<rect width="100" height="100" fill="${opts.background}"/>` : '';
  const cellsSvg = L.cells
    .map((c) => {
      if (c.foot) return `<rect x="${r2(c.x)}" y="${r2(c.y)}" width="${r2(L.size)}" height="${r2(L.size)}" fill="${ink}"/>`;
      if (grid === 5 || bodyStyle === 'tint') return `<rect x="${r2(c.x)}" y="${r2(c.y)}" width="${r2(L.size)}" height="${r2(L.size)}" fill="${ink}" fill-opacity=".5"/>`;
      const h = L.stroke / 2;
      return `<rect x="${r2(c.x + h)}" y="${r2(c.y + h)}" width="${r2(L.size - L.stroke)}" height="${r2(L.size - L.stroke)}" fill="none" stroke="${ink}" stroke-width="${r2(L.stroke)}"/>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" ${a11y}>${opts.title ? `<title>${opts.title}</title>` : ''}${bg}${cellsSvg}</svg>`;
}

/** Pick the grid for a rendered pixel size. */
export const gridForSize = (px: number): MarkGrid => (px <= 16 ? 5 : 7);

export const MARK_SVG = markSvg({ title: 'Omega' });
export const MARK_SVG_SMALL = markSvg({ grid: 5, title: 'Omega' });
