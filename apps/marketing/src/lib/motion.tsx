import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { MotionProvider, useMotionSettings, useReducedMotion } from '@omega/design';

/**
 * Motion policy (design/creative-direction.md + @omega/design motion tokens):
 *  - prefers-reduced-motion OR the in-page switch => the fully designed static version;
 *  - no frames when idle, nothing while the tab is hidden or the scene is off screen;
 *  - low-power devices get capped pixel ratio and fewer lattice cells.
 */
export const EASE_UNFOLD = 'cubic-bezier(.2,.7,.1,1)';
export const EASE_ORBIT = 'cubic-bezier(.6,0,.2,1)';
export const DUR = { press: 90, fast: 140, unfold: 220, unfoldLong: 260, orbit: 320, pulse: 900, closure: 1100 } as const;

/** JS versions of the two curves (cubic-bezier solved numerically). */
function bezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const dx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  return (x: number) => {
    if (x <= 0) return 0; if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i++) { const d = dx(t); if (Math.abs(d) < 1e-6) break; t -= (sx(t) - x) / d; }
    return sy(Math.min(1, Math.max(0, t)));
  };
}
export const easeUnfold = bezier(0.2, 0.7, 0.1, 1);
export const easeOrbit = bezier(0.6, 0, 0.2, 1);

/**
 * The motion switch itself is @omega/design's MotionProvider (OS reduced-motion always wins; the in-page switch
 * can only reduce). This wrapper persists the switch, mirrors the effective state onto <html data-motion> for
 * the site's CSS, and adds a low-power flag for adaptive scenes.
 */
const LowPower = createContext(false);
const KEY = 'omega.site.motion';

function detectLowPower(): boolean {
  const n = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  return (n.hardwareConcurrency ?? 8) <= 4 || (n.deviceMemory ?? 8) <= 4 || !!n.connection?.saveData;
}

function HtmlFlag() {
  const reduced = useReducedMotion();
  useEffect(() => { document.documentElement.dataset.motion = reduced ? 'off' : 'on'; }, [reduced]);
  return null;
}

export function SiteMotionProvider({ children }: { children: ReactNode }) {
  const [app, setApp] = useState<boolean>(() => { try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; } });
  const lowPower = useMemo(detectLowPower, []);
  const onChange = useCallback((on: boolean) => {
    setApp(on);
    try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
  }, []);
  return (
    <MotionProvider motion={app} onMotionChange={onChange} wrapper={false}>
      <LowPower.Provider value={lowPower}>
        <HtmlFlag />
        {children}
      </LowPower.Provider>
    </MotionProvider>
  );
}

/** motion = effective (false when the OS or the switch reduces it). */
export function useMotion() {
  const s = useMotionSettings();
  const lowPower = useContext(LowPower);
  return { motion: !s.reduced, systemReduced: s.system, appMotion: s.appMotion, setMotion: s.setAppMotion, lowPower };
}

export function dprCap(lowPower: boolean): number {
  return Math.min(window.devicePixelRatio || 1, lowPower ? 1.5 : 2);
}

/** True while the element intersects the viewport (plus margin). */
export function useInView<T extends Element>(ref: RefObject<T | null>, rootMargin = '0px'): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setInView(!!e?.isIntersecting), { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

/**
 * A demand-driven animation loop. `draw(now)` returns true while it needs another frame.
 * Nothing runs while `active` is false (off screen) or the document is hidden.
 */
export function useLoop(draw: (now: number) => boolean, active: boolean) {
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const raf = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const tick = useCallback((now: number) => {
    raf.current = 0;
    if (!activeRef.current || document.hidden) return;
    if (drawRef.current(now)) raf.current = requestAnimationFrame(tick);
  }, []);
  const wake = useCallback(() => {
    if (raf.current || !activeRef.current || document.hidden) return;
    raf.current = requestAnimationFrame(tick);
  }, [tick]);
  useEffect(() => {
    if (active) wake();
    else if (raf.current) { cancelAnimationFrame(raf.current); raf.current = 0; }
  }, [active, wake]);
  useEffect(() => {
    const vis = () => { if (document.hidden) { if (raf.current) cancelAnimationFrame(raf.current); raf.current = 0; } else wake(); };
    document.addEventListener('visibilitychange', vis);
    return () => { document.removeEventListener('visibilitychange', vis); if (raf.current) cancelAnimationFrame(raf.current); raf.current = 0; };
  }, [wake]);
  return wake;
}

/**
 * Scroll-linked progress for an element: 0 when its top reaches the bottom of the viewport, 1 when its top
 * reaches the top. Listens only while the element is near the viewport; writes at most once per frame.
 * With motion off the callback receives the resting value 1.
 */
export function useScrollProgress<T extends HTMLElement>(ref: RefObject<T | null>, cb: (p: number) => void, opts: { motion: boolean; span?: number } ) {
  const near = useInView(ref, '20% 0px 20% 0px');
  const cbRef = useRef(cb);
  cbRef.current = cb;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!opts.motion) { cbRef.current(1); return; }
    if (!near) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const span = (opts.span ?? 1) * innerHeight;
      const p = Math.min(1, Math.max(0, (innerHeight - r.top) / span));
      cbRef.current(p);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(measure); };
    measure();
    addEventListener('scroll', on, { passive: true });
    addEventListener('resize', on);
    return () => { removeEventListener('scroll', on); removeEventListener('resize', on); if (raf) cancelAnimationFrame(raf); };
  }, [ref, near, opts.motion, opts.span]);
}
