/**
 * Adaptive unit lattice. One printed cell = 10^k base units, chosen so the total fits in `maxCells`.
 * Pure bigint; no floats except the partial-cell fraction for drawing. Framework-free.
 */
import { formatFixed } from './geometry.ts';

export type CellStyle = 'ink' | 'hatch' | 'outline' | 'dotted';

export interface LatticeSegment {
  id: string;
  amountRaw: bigint;
  style: CellStyle;
  label: string;
}

export interface LatticeCell {
  index: number;
  segmentId: string;
  style: CellStyle;
  /** 0 < fill ≤ 1; < 1 only for a segment's last, partial cell. */
  fill: number;
}

export interface LatticeLayout {
  /** Raw base units per cell. */
  unitRaw: bigint;
  /** Printed unit label, e.g. "0.1 ETH". */
  unitLabel: string;
  cells: LatticeCell[];
  /** Per-segment whole and partial cell counts (for the legend). */
  counts: { id: string; whole: bigint; remainderRaw: bigint }[];
}

/** Smallest power of ten (≥ 10^minExp) such that ceil(total / unit) ≤ maxCells. */
export function chooseUnit(totalRaw: bigint, maxCells: number, minExp = 0): bigint {
  let unit = 10n ** BigInt(Math.max(0, minExp));
  const max = BigInt(Math.max(1, maxCells));
  while ((totalRaw + unit - 1n) / unit > max) unit *= 10n;
  return unit;
}

export function trimUnitLabel(unitRaw: bigint, decimals: number, symbol: string): string {
  const t = formatFixed(unitRaw, decimals, decimals).text;
  const trimmed = t.includes('.') ? t.replace(/0+$/, '').replace(/\.$/, '') : t;
  return `${trimmed} ${symbol}`;
}

export function layoutLattice(segments: readonly LatticeSegment[], decimals: number, symbol: string, maxCells = 60, fixedUnitRaw?: bigint): LatticeLayout {
  const total = segments.reduce((a, s) => a + (s.amountRaw > 0n ? s.amountRaw : 0n), 0n);
  const unitRaw = fixedUnitRaw ?? chooseUnit(total, maxCells);
  const cells: LatticeCell[] = [];
  const counts: LatticeLayout['counts'] = [];
  for (const s of segments) {
    const amt = s.amountRaw > 0n ? s.amountRaw : 0n;
    const whole = amt / unitRaw;
    const rem = amt % unitRaw;
    counts.push({ id: s.id, whole, remainderRaw: rem });
    for (let i = 0n; i < whole; i++) cells.push({ index: cells.length, segmentId: s.id, style: s.style, fill: 1 });
    if (rem > 0n) {
      // display-only fraction, at 1/1000 resolution, minimum visible 0.08
      const f = Number((rem * 1000n) / unitRaw) / 1000;
      cells.push({ index: cells.length, segmentId: s.id, style: s.style, fill: Math.max(0.08, f) });
    }
  }
  return { unitRaw, unitLabel: trimUnitLabel(unitRaw, decimals, symbol), cells, counts };
}
