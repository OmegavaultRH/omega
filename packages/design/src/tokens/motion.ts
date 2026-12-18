/**
 * Motion. Default: no frames when idle and nothing while hidden. Unfolds 180–260 ms, orbit 320 ms.
 * Ambient hatch drift is capped at 15 fps (CSS `steps()`), and is removed entirely under reduced motion.
 */

export const duration = {
  instant: 0,
  press: 90,
  fast: 140,
  unfold: 220,
  unfoldLong: 260,
  orbit: 320,
  pulse: 900,
  closure: 1100,
  /** One full hatch period of ambient drift. 18 steps over 1200 ms = 15 fps. */
  hatchPeriod: 1200,
} as const;

export const easing = {
  /** Unfold / appear. */
  unfold: 'cubic-bezier(.2,.7,.1,1)',
  /** Orbit rotation (bezel turns to the focused destination). */
  orbit: 'cubic-bezier(.6,0,.2,1)',
  linear: 'linear',
} as const;

/** Ambient frame-rate cap. Steps per hatch period = hatchPeriod * fps / 1000. */
export const ambientFps = 15;
export const hatchSteps = Math.round((duration.hatchPeriod * ambientFps) / 1000);

/**
 * Reduced-motion policy (applies when the OS asks for it OR the in-app Motion switch is off):
 *  - remove: orbit rotation easing, unfold transitions, pulse ring, closure draw, hatch drift, sheet slide;
 *  - keep: instant state changes, focus rings, live-region announcements, every printed word;
 *  - static is the designed state, not a degraded one.
 */
export const reducedMotionPolicy = {
  removes: ['orbitRotation', 'unfold', 'pulse', 'closure', 'hatchDrift', 'sheetSlide', 'toastSlide'],
  keeps: ['stateChange', 'focusRing', 'liveRegion', 'printedWords'],
} as const;

/** Sound: off by default; one synthesized printer tick on caller-confirmed finality only. Haptics: local input only. */
export const soundPolicy = { defaultOn: false, events: ['finality'] } as const;
