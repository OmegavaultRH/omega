/**
 * Omega Glass — the shared design tokens for the extension, the web app and the mobile app.
 * Framework-free: CSS consumers use the generated custom properties (glass/tokens.css, `--g-*`); React Native reads
 * these objects directly. Change values HERE, then run `pnpm --filter @omega/design gen:glass`.
 * Spec: packages/design/GLASS.md.
 */

export type GlassTheme = 'light' | 'dark';

/** Colour roles. Text roles are checked against the most transparent glass over the page colour (glass.test.ts). */
export interface GlassColors {
  /** Page colour under everything. */
  bg: string;
  /** Three soft ambient light pools painted behind the glass (top-left, right, bottom). */
  fieldA: string;
  fieldB: string;
  fieldC: string;
  /** The Ω watermark and the fine grid; deliberately near-invisible. */
  mark: string;
  grid: string;
  text: string;
  text2: string;
  text3: string;
  /** Primary action fill (charcoal in light, near-white in dark) and the text on it. */
  accent: string;
  onAccent: string;
  /** Glass layers, weakest → strongest. */
  glassWeak: string;
  glass: string;
  glassStrong: string;
  glassPress: string;
  /** Specular top edge of a glass layer. */
  edge: string;
  hair: string;
  hairStrong: string;
  fill: string;
  fill2: string;
  good: string;
  goodBg: string;
  warn: string;
  warnBg: string;
  warnEdge: string;
  bad: string;
  badBg: string;
  info: string;
  infoBg: string;
  /** Pending / live indicator (pulses). */
  live: string;
  /** One restrained highlight (signal amber), used for "needs your attention" dots only. */
  signal: string;
  scrim: string;
  focus: string;
  /** Chart line + area. */
  chartLine: string;
  chartFillTop: string;
  chartFillBottom: string;
  /** Shadows and inner highlight (CSS box-shadow syntax). */
  shadow: string;
  shadowLg: string;
  inset: string;
}

export const glassColors: Record<GlassTheme, GlassColors> = {
  light: {
    bg: '#f3f4f7',
    fieldA: 'rgba(206, 220, 255, 0.55)',
    fieldB: 'rgba(232, 226, 255, 0.5)',
    fieldC: 'rgba(255, 235, 222, 0.42)',
    mark: 'rgba(14, 15, 18, 0.035)',
    grid: 'rgba(14, 15, 18, 0.035)',
    text: '#0e0f12',
    text2: '#4a4c55',
    text3: '#60626b',
    accent: '#16171a',
    onAccent: '#ffffff',
    glassWeak: 'rgba(255, 255, 255, 0.42)',
    glass: 'rgba(255, 255, 255, 0.64)',
    glassStrong: 'rgba(255, 255, 255, 0.84)',
    glassPress: 'rgba(14, 15, 18, 0.05)',
    edge: 'rgba(255, 255, 255, 0.95)',
    hair: 'rgba(14, 15, 18, 0.075)',
    hairStrong: 'rgba(14, 15, 18, 0.15)',
    fill: 'rgba(14, 15, 18, 0.04)',
    fill2: 'rgba(14, 15, 18, 0.07)',
    good: '#12754a',
    goodBg: 'rgba(18, 117, 74, 0.1)',
    warn: '#8a5300',
    warnBg: 'rgba(232, 163, 58, 0.17)',
    warnEdge: 'rgba(200, 130, 20, 0.42)',
    bad: '#b42318',
    badBg: 'rgba(180, 35, 24, 0.085)',
    info: '#1d4ed8',
    infoBg: 'rgba(29, 78, 216, 0.08)',
    live: '#2563eb',
    signal: '#e8a33a',
    scrim: 'rgba(18, 20, 26, 0.26)',
    focus: '#16171a',
    chartLine: '#16171a',
    chartFillTop: 'rgba(22, 23, 26, 0.12)',
    chartFillBottom: 'rgba(22, 23, 26, 0)',
    shadow: '0 1px 1px rgba(14, 15, 18, 0.03), 0 6px 20px -6px rgba(26, 30, 48, 0.1), 0 18px 40px -20px rgba(26, 30, 48, 0.14)',
    shadowLg: '0 2px 4px rgba(14, 15, 18, 0.04), 0 22px 54px -14px rgba(26, 30, 48, 0.24)',
    inset: 'inset 0 1px 0 rgba(255, 255, 255, 0.95)',
  },
  dark: {
    bg: '#0a0b0d',
    fieldA: 'rgba(88, 72, 170, 0.26)',
    fieldB: 'rgba(36, 92, 140, 0.24)',
    fieldC: 'rgba(120, 80, 64, 0.16)',
    mark: 'rgba(255, 255, 255, 0.035)',
    grid: 'rgba(255, 255, 255, 0.03)',
    text: '#f4f4f6',
    text2: '#b4b5bd',
    text3: '#9a9ba4',
    accent: '#f4f4f6',
    onAccent: '#0e0f12',
    glassWeak: 'rgba(40, 40, 48, 0.4)',
    glass: 'rgba(32, 33, 40, 0.58)',
    glassStrong: 'rgba(28, 29, 35, 0.86)',
    glassPress: 'rgba(255, 255, 255, 0.07)',
    edge: 'rgba(255, 255, 255, 0.09)',
    hair: 'rgba(255, 255, 255, 0.08)',
    hairStrong: 'rgba(255, 255, 255, 0.16)',
    fill: 'rgba(255, 255, 255, 0.06)',
    fill2: 'rgba(255, 255, 255, 0.1)',
    good: '#4ade80',
    goodBg: 'rgba(74, 222, 128, 0.12)',
    warn: '#fbbf5a',
    warnBg: 'rgba(251, 191, 90, 0.14)',
    warnEdge: 'rgba(251, 191, 90, 0.4)',
    bad: '#ff8a80',
    badBg: 'rgba(255, 138, 128, 0.12)',
    info: '#93b4ff',
    infoBg: 'rgba(147, 180, 255, 0.12)',
    live: '#7aa2ff',
    signal: '#e8a33a',
    scrim: 'rgba(0, 0, 0, 0.5)',
    focus: '#f4f4f6',
    chartLine: '#f4f4f6',
    chartFillTop: 'rgba(244, 244, 246, 0.14)',
    chartFillBottom: 'rgba(244, 244, 246, 0)',
    shadow: '0 1px 1px rgba(0, 0, 0, 0.3), 0 10px 30px -10px rgba(0, 0, 0, 0.55)',
    shadowLg: '0 2px 4px rgba(0, 0, 0, 0.4), 0 24px 60px -12px rgba(0, 0, 0, 0.7)',
    inset: 'inset 0 1px 0 rgba(255, 255, 255, 0.07)',
  },
};

/** Corner radii (px). Glass surfaces never have sharp corners; data chips stay small. */
export const glassRadius = { xs: 6, sm: 10, md: 14, lg: 20, xl: 24, sheet: 26, pill: 999 } as const;

/** Backdrop blur per layer (px) + saturation boost. React Native: use `blur` with @react-native-community/blur. */
export const glassBlur = {
  layer: { blur: 22, saturate: 1.7 },
  strong: { blur: 30, saturate: 1.8 },
  scrim: { blur: 3, saturate: 1 },
} as const;

/** Spacing scale (px). 4-pt grid; screen gutter 16; card padding 16; hero 20. */
export const glassSpace = { 0: 0, 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40 } as const;

/** Motion. Durations in ms; curves as CSS cubic-bezier control points (RN: Easing.bezier(...)). */
export const glassMotion = {
  spring: [0.32, 0.72, 0, 1] as const,
  out: [0.2, 0.8, 0.2, 1] as const,
  dur: 380,
  durFast: 160,
  durSlow: 900,
  /** Block assembly: each Ω block lands after `stagger × order` ms. */
  blockStagger: 260,
  /** Watermark parallax: max offset in px for the pointer, and the idle drift period. */
  parallax: 10,
  driftPeriod: 60_000,
} as const;

/** Type. System UI stack (SF Pro / Segoe / Roboto); data in the platform mono. Numbers are always tabular. */
export const glassType = {
  sans: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  mono: "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
  /** [size px, line-height, weight, letter-spacing em] */
  hero: [44, 1.0, 700, -0.04],
  display: [30, 1.08, 750, -0.028],
  title: [26, 1.12, 700, -0.022],
  headline: [17, 1.25, 650, -0.012],
  body: [15, 1.42, 400, -0.005],
  callout: [14, 1.45, 400, 0],
  label: [12.5, 1.3, 600, 0],
  micro: [11, 1.2, 650, 0.06],
  data: [13, 1.4, 500, -0.01],
} as const;

const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/([a-z])(\d)/g, '$1-$2');

/** `--g-*` custom-property name for a colour role, e.g. text2 → --g-text-2, glassStrong → --g-glass-strong. */
export function glassVar(role: keyof GlassColors): string {
  return `--g-${kebab(role)}`;
}

function block(colors: GlassColors): string {
  return Object.entries(colors)
    .map(([k, v]) => `  ${glassVar(k as keyof GlassColors)}: ${v};`)
    .join('\n');
}

const bez = (c: readonly number[]) => `cubic-bezier(${c.join(', ')})`;

/** The full tokens stylesheet (light default, dark via data-theme="graphite"|"dark" or the system setting). */
export function glassTokensCss(): string {
  const r = glassRadius;
  const b = glassBlur;
  const m = glassMotion;
  return `/* GENERATED from packages/design/src/glass/tokens.ts by scripts/gen-glass.mjs. Do not edit by hand. */

/* ---------------------------------------------------------------- light (default) */
:root,
html[data-theme='paper'],
html[data-theme='light'] {
  color-scheme: light;
${block(glassColors.light)}
}

/* ---------------------------------------------------------------- dark */
html[data-theme='graphite'],
html[data-theme='dark'] {
  color-scheme: dark;
${block(glassColors.dark)}
}
@media (prefers-color-scheme: dark) {
  html:not([data-theme]),
  html[data-theme='system'] {
    color-scheme: dark;
${block(glassColors.dark).replace(/^ {2}/gm, '    ')}
  }
}

/* ---------------------------------------------------------------- shape, depth, motion, type */
:root {
  --g-font: ${glassType.sans};
  --g-mono: ${glassType.mono};
  --g-r-xs: ${r.xs}px;
  --g-r-sm: ${r.sm}px;
  --g-r-md: ${r.md}px;
  --g-r-lg: ${r.lg}px;
  --g-r-xl: ${r.xl}px;
  --g-r-sheet: ${r.sheet}px;
  --g-blur: blur(${b.layer.blur}px) saturate(${b.layer.saturate});
  --g-blur-strong: blur(${b.strong.blur}px) saturate(${b.strong.saturate});
  --g-blur-scrim: blur(${b.scrim.blur}px);
  --g-spring: ${bez(m.spring)};
  --g-out: ${bez(m.out)};
  --g-dur: ${m.dur}ms;
  --g-dur-fast: ${m.durFast}ms;
  --g-dur-slow: ${m.durSlow}ms;
  --g-stagger: ${m.blockStagger}ms;
  --g-parallax: ${m.parallax}px;
}
@media (prefers-reduced-motion: reduce) {
  :root { --g-dur: 0ms; --g-dur-fast: 0ms; --g-dur-slow: 0ms; --g-stagger: 0ms; --g-parallax: 0px; }
}
[data-motion='off'] { --g-dur: 0ms; --g-dur-fast: 0ms; --g-dur-slow: 0ms; --g-stagger: 0ms; --g-parallax: 0px; }

/* ---------------------------------------------------------------- bridge: @omega/design om-* components follow Glass */
:root, html[data-theme] {
  --om-font-sans: var(--g-font);
  --om-font-mono: var(--g-mono);
  --om-paper: var(--g-bg);
  --om-paper-raised: var(--g-glass-strong);
  --om-paper-sunk: var(--g-fill-2);
  --om-ink: var(--g-text);
  --om-ink-muted: var(--g-text-2);
  --om-rule: var(--g-hair);
  --om-rule-strong: var(--g-hair-strong);
  --om-hatch: var(--g-text-3);
  --om-dotted: var(--g-text-3);
  --om-signal: var(--g-signal);
  --om-on-signal: #111113;
  --om-inverse: var(--g-accent);
  --om-on-inverse: var(--g-on-accent);
  --om-focus-ring: var(--g-focus);
  --om-focus-halo: transparent;
  --om-scrim: var(--g-scrim);
  --om-lens: var(--g-glass-strong);
}
`;
}
