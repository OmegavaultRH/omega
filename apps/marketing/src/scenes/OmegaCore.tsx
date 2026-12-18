import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from 'react';
import { OMEGA_MARK_ORDER, OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX } from '@omega/design/glass/mark';
import { useInView, useMotion } from '../lib/motion.tsx';
import { C, MARK, R, REGION_TEXT, TRANSIT, TRANSIT_IDX, WALLET_CELLS, inkAt, regionAt, transitTransform, type Region } from './coreGeometry.ts';

export interface BezelStop { id: string; label: string; no: string; href: string }
type Reg = Exclude<Region, 'none'>;

interface Props {
  /** 0..1 print progress driven by scroll (owner computes it). */
  progress: number;
  stops: BezelStop[];
  onRegion?: (r: Reg) => void;
  onNavigate: (href: string) => void;
}

/** Bezel stops sit on the upper arc, 9 o'clock to 3 o'clock, clear of the legend below. */
const stopAngle = (i: number, n: number) => Math.PI + (i / Math.max(1, n - 1)) * Math.PI;
const TRANSIT_SET = new Set<number>(TRANSIT_IDX);
const TICKS = Array.from({ length: 120 }, (_, k) => k);

/**
 * The arrival object: the official Ω assembled inside a glass vault. SVG + CSS; no animation loop. Scroll moves the
 * four transit blocks home (they ink only at the end), the pointer tilts the glass layers (parallax) and inspects a
 * region, the bezel turns toward a hovered chapter. Idle = no JavaScript work; CSS loops pause off screen. With
 * motion off everything is drawn at rest.
 */
export function OmegaCore({ progress, stops, onRegion, onNavigate }: Props) {
  const { motion } = useMotion();
  const stage = useRef<HTMLDivElement>(null);
  const live = useInView(stage, '80px');
  const [focus, setFocus] = useState<Reg | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; r: Reg } | null>(null);
  const [bezel, setBezel] = useState<number | null>(null);
  const p = motion ? progress : 1;
  const ink = inkAt(p);

  // pointer → tilt (one rAF per move at most; the CSS transition does the easing)
  const raf = useRef(0);
  const ptr = useRef({ x: 0, y: 0 });
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  const lastRegion = useRef<Region>('none');
  const onMove = (e: RPointerEvent<HTMLDivElement>) => {
    const el = stage.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (motion) {
      ptr.current = { x: (x / r.width) * 2 - 1, y: (y / r.height) * 2 - 1 };
      if (!raf.current) raf.current = requestAnimationFrame(() => {
        raf.current = 0;
        el.style.setProperty('--px', ptr.current.x.toFixed(3));
        el.style.setProperty('--py', ptr.current.y.toFixed(3));
      });
    }
    const d = (Math.hypot(x - r.width / 2, y - r.height / 2) / r.width) * 1000;
    const reg = regionAt(d);
    setHover(reg === 'none' ? null : { x, y, r: reg });
    if (reg !== lastRegion.current) { lastRegion.current = reg; if (reg !== 'none') onRegion?.(reg); }
  };
  const onLeave = () => {
    setHover(null);
    lastRegion.current = 'none';
    stage.current?.style.setProperty('--px', '0');
    stage.current?.style.setProperty('--py', '0');
  };

  const shown = focus ?? hover?.r ?? null;
  const bz = bezel === null ? 0 : ((stopAngle(bezel, stops.length) + Math.PI / 2) * 180) / Math.PI;
  const desc = 'The Omega Core: the Omega mark inside a round glass vault. Centre: the mark’s inked blocks, inside a double glass wall, the protected vault. '
    + 'Around it a transit track with four hatched blocks in transit, not final. Outside: outlined cells, the ordinary wallet, not protected by Omega. '
    + (p > 0.82 && motion ? 'The four transit blocks have moved into the vault and are now inked. ' : '')
    + 'Illustration only: no wallet is connected and nothing is sent.';

  return (
    <div className="core">
      <div
        ref={stage}
        className={`core-stage${live && motion ? ' is-live' : ''}${shown ? ' has-focus' : ''}`}
        data-focus={shown ?? undefined}
        style={{ '--p': p.toFixed(3), '--ink': ink.toFixed(3), '--bz': `${bz.toFixed(1)}deg` } as CSSProperties}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={onLeave}
        onPointerCancel={onLeave}
      >
        <div className="core-glow" aria-hidden="true" />
        <svg className="core-svg core-back" viewBox="0 0 1000 1000" aria-hidden="true">
          <defs>
            <radialGradient id="core-halo" cx="50%" cy="50%" r="50%">
              <stop offset="0.45" stopColor="currentColor" stopOpacity="0" />
              <stop offset="0.5" stopColor="currentColor" stopOpacity="0.06" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g className="core-l core-bezel">
            {TICKS.map((k) => {
              const a = (k / 120) * Math.PI * 2;
              const major = k % 10 === 0;
              const r1 = major ? R.tickMajor : R.tick1;
              return <line key={k} className={major ? 'tk tk-major' : 'tk'} x1={C + Math.cos(a) * R.tick0} y1={C + Math.sin(a) * R.tick0} x2={C + Math.cos(a) * r1} y2={C + Math.sin(a) * r1} />;
            })}
          </g>
          <path className="core-notch" d={`M${C} ${C - R.tickMajor - 8} l-7 -12 h14 z`} />
          <g className="core-l core-ring" data-r="ring">
            <circle className="court" cx={C} cy={C} r={R.court} />
            <circle cx={C} cy={C} r={(R.ringIn + R.ringOut) / 2} fill="url(#core-halo)" stroke="none" />
            {WALLET_CELLS.map((c, i) => (
              <rect key={i} className="wcell" x={c.x - 7} y={c.y - 7} width="14" height="14" rx="3.5" transform={`rotate(${c.a.toFixed(1)} ${c.x.toFixed(1)} ${c.y.toFixed(1)})`} style={{ '--i': i % 24 } as CSSProperties} />
            ))}
          </g>
          <g className="core-l core-track" data-r="track">
            <circle className="track-bed" cx={C} cy={C} r={R.track} />
            <circle className="track-run" cx={C} cy={C} r={R.track} />
          </g>
        </svg>
        <div className="core-disc" data-r="lens" aria-hidden="true"><span className="core-sweep" /></div>
        <svg className="core-svg core-front" viewBox="0 0 1000 1000" role="img" aria-label={desc}>
          <defs>
            <linearGradient id="core-rim" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="var(--core-rim-a)" />
              <stop offset="0.5" stopColor="var(--core-rim-b)" />
              <stop offset="1" stopColor="var(--core-rim-a)" />
            </linearGradient>
          </defs>
          <g className="core-l core-walls" data-r="walls">
            <circle cx={C} cy={C} r={R.wallIn} className="wall wall-in" />
            <circle cx={C} cy={C} r={R.wallOut} className="wall wall-out" />
          </g>
          <g className="core-l core-mark" data-r="lens">
            <svg x={MARK.x} y={MARK.y} width={MARK.w} height={(727 * MARK.w) / 832} viewBox={OMEGA_MARK_VIEWBOX} overflow="visible">
              <defs>
                <pattern id="core-hatch" width="70" height="70" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <rect width="70" height="70" fill="currentColor" opacity="0.08" />
                  <line x1="0" y1="0" x2="0" y2="70" stroke="currentColor" strokeWidth="22" />
                </pattern>
              </defs>
              <g transform={OMEGA_MARK_TRANSFORM} className="mark-body">
                {OMEGA_MARK_PATHS.map((d, i) => (TRANSIT_SET.has(i) ? <path key={i} d={d} className="mark-slot" /> : <path key={i} d={d} className="mark-blk" style={{ '--o': OMEGA_MARK_ORDER[i]!.toFixed(3) } as CSSProperties} />))}
              </g>
              {TRANSIT.map((b) => (
                <g key={b.idx} className="transit" data-r={p < 0.82 ? 'track' : 'lens'} transform={transitTransform(b, p)}>
                  <g transform={OMEGA_MARK_TRANSFORM}>
                    <path d={OMEGA_MARK_PATHS[b.idx]} className="transit-hatch" />
                    <path d={OMEGA_MARK_PATHS[b.idx]} className="transit-ink" style={{ opacity: ink }} />
                  </g>
                </g>
              ))}
            </svg>
          </g>
        </svg>
        {hover && (
          <div className="core-note" aria-hidden="true" style={{ transform: `translate(${Math.round(hover.x)}px, ${Math.round(hover.y)}px)` }}>
            <span className="core-note__body"><b>{REGION_TEXT[hover.r].word}</b> {REGION_TEXT[hover.r].text}</span>
          </div>
        )}
        <nav className="core-bezel-nav" aria-label="Chapters on the bezel">
          {stops.map((s, i) => {
            const a = stopAngle(i, stops.length);
            return (
              <a key={s.id} href={s.href} className="core-stop" style={{ '--ax': Math.cos(a).toFixed(4), '--ay': Math.sin(a).toFixed(4), '--i': i } as CSSProperties}
                onMouseEnter={() => setBezel(i)} onFocus={() => setBezel(i)} onMouseLeave={() => setBezel(null)} onBlur={() => setBezel(null)}
                onClick={(e) => { e.preventDefault(); onNavigate(s.href); }}>
                <span className="core-stop__n">{s.no}</span> {s.label}
              </a>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
