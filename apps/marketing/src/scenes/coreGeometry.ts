import { OMEGA_MARK_PATHS } from '@omega/design/glass/mark';

/**
 * Geometry of the arrival core: the official Ω inside a glass vault, drawn in one 1000 × 1000 view box.
 *   lens  (r ≤ 250)       the Ω, inked blocks = final, inside the vault walls
 *   walls (250–300)       the glass wall (double rim) = the vault boundary
 *   track (300–350)       the transit track: four hatched blocks in transit, never inked before finality
 *   ring  (350–455)       outlined cells = the ordinary wallet ("courtyard"), not protected by Omega
 */
export type Region = 'lens' | 'walls' | 'track' | 'ring' | 'none';

export const REGION_TEXT: Record<Exclude<Region, 'none'>, { word: string; text: string }> = {
  lens: { word: 'Ink', text: 'Final, inside the vault walls.' },
  walls: { word: 'Walls', text: 'The vault boundary. Only an enrolled device key opens it.' },
  track: { word: 'Hatch', text: 'In transit. Not final, so never inked.' },
  ring: { word: 'Outline', text: 'Your ordinary wallet. Not protected by Omega.' },
};

export const C = 500;
export const R = { disc: 236, wallIn: 246, wallOut: 260, track: 318, ringIn: 372, ringOut: 428, court: 448, tick0: 462, tick1: 474, tickMajor: 486 } as const;

export function regionAt(d: number): Region {
  if (d <= 250) return 'lens';
  if (d <= 300) return 'walls';
  if (d <= 350) return 'track';
  if (d <= 455) return 'ring';
  return 'none';
}

/** Where the mark sits in the view box: 330 units wide, optically centred in the lens. */
export const MARK = { w: 330, s: 330 / 832, x: C - 165, y: C - (727 * (330 / 832)) / 2 - 6 } as const;

/** Bounding box of one mark block, in mark view-box units (190 268 832 727), from its path data. */
function bbox(d: string) {
  const tok = d.match(/[a-zA-Z]|-?\d*\.?\d+/g) ?? [];
  let cmd = '';
  let x = 0;
  let y = 0;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < tok.length; ) {
    const t = tok[i]!;
    if (/[a-zA-Z]/.test(t)) { cmd = t; i++; continue; }
    const n = (k: number) => Number(tok[i + k]);
    if (cmd === 'M') { x = n(0); y = n(1); xs.push(x); ys.push(y); i += 2; cmd = 'l'; }
    else if (cmd === 'l') { x += n(0); y += n(1); xs.push(x); ys.push(y); i += 2; }
    else if (cmd === 'c') { xs.push(x + n(0), x + n(2)); ys.push(y + n(1), y + n(3)); x += n(4); y += n(5); xs.push(x); ys.push(y); i += 6; }
    else i++;
  }
  // trace space → mark view box: translate(0 1254) scale(0.1 -0.1)
  const X = xs.map((v) => v / 10);
  const Y = ys.map((v) => 1254 - v / 10);
  return { x0: Math.min(...X), x1: Math.max(...X), y0: Math.min(...Y), y1: Math.max(...Y) };
}

/** The four blocks that arrive from the transit track: the Ω's detached squares (top right, right, left, far left). */
export const TRANSIT_IDX = [3, 13, 14, 18] as const;

export interface TransitBlock {
  idx: number;
  /** Home centre in mark units. */
  hx: number; hy: number;
  /** Home centre and its polar position in view-box units. */
  ox: number; oy: number; rh: number; ah: number;
  /** Start angle on the track. */
  a0: number;
}

export const TRANSIT: TransitBlock[] = TRANSIT_IDX.map((idx, k) => {
  const b = bbox(OMEGA_MARK_PATHS[idx]!);
  const hx = (b.x0 + b.x1) / 2;
  const hy = (b.y0 + b.y1) / 2;
  const ox = MARK.x + (hx - 190) * MARK.s;
  const oy = MARK.y + (hy - 268) * MARK.s;
  return { idx, hx, hy, ox, oy, rh: Math.hypot(ox - C, oy - C), ah: Math.atan2(oy - C, ox - C), a0: -1.2 + k * 0.4 };
});

const ease = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);

/** SVG transform for a transit block at print progress p (0 = on the track, 1 = home), in mark units. */
export function transitTransform(b: TransitBlock, p: number): string {
  const e = ease(p / 0.8);
  const ta = Math.min(1, e * 1.6);
  const tr = Math.min(1, Math.max(0, e * 1.6 - 0.6));
  const da = Math.atan2(Math.sin(b.ah - b.a0), Math.cos(b.ah - b.a0));
  const a = b.a0 + da * ta;
  const r = R.track + (b.rh - R.track) * tr;
  const px = C + Math.cos(a) * r;
  const py = C + Math.sin(a) * r;
  const dx = (px - b.ox) / MARK.s;
  const dy = (py - b.oy) / MARK.s;
  const k = 1 + 1.1 * (1 - tr);
  return `translate(${(b.hx + dx).toFixed(2)} ${(b.hy + dy).toFixed(2)}) scale(${k.toFixed(3)}) translate(${(-b.hx).toFixed(2)} ${(-b.hy).toFixed(2)})`;
}

/** 0 → 1 as the blocks settle: hatch gives way to ink only at the very end (finality). */
export const inkAt = (p: number) => ease((p - 0.82) / 0.18);

/** Outlined wallet cells in two loose rings (deterministic gaps so it reads as scattered, not a dial). */
export const WALLET_CELLS: { x: number; y: number; a: number }[] = (() => {
  const out: { x: number; y: number; a: number }[] = [];
  const rings = [R.ringIn + 12, R.ringOut - 14];
  rings.forEach((r, ri) => {
    const n = ri === 0 ? 52 : 60;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + ri * 0.05;
      const keep = ((i * 7 + ri * 3) % 10) < 6;
      if (!keep) continue;
      out.push({ x: C + Math.cos(a) * r, y: C + Math.sin(a) * r, a: (a * 180) / Math.PI });
    }
  });
  return out;
})();
