/**
 * Omega Glass for React Native.
 *
 * The ONLY source of values is the shared, framework-free token file `packages/design/src/glass/tokens.ts`
 * (spec: packages/design/GLASS.md), the same tokens the extension and the web app compile to CSS custom properties.
 * This module maps them to what React Native understands:
 *   - colours: passed through unchanged (RN accepts the same rgba()/hex strings);
 *   - shadows: RN 0.88 accepts CSS `boxShadow` strings, so `shadow`/`shadowLg`/`inset` are passed through too;
 *   - blur: CSS px radii → expo-blur `intensity` (native) or CSS `backdropFilter` (web preview);
 *   - motion: CSS cubic-bezier control points → `Easing.bezier`, durations unchanged;
 *   - type: CSS font stacks → the platform's system face (SF Pro on iOS, Roboto on Android) and a monospace face.
 *
 * Nothing here is hand-tuned colour: change a value in the shared token file and every surface follows.
 */
import { glassBlur, glassColors, glassMotion, glassRadius, glassSpace, glassType, type GlassColors, type GlassTheme } from '@omega/design/glass/tokens';

export type { GlassColors, GlassTheme };
export { glassColors, glassMotion, glassRadius, glassSpace, glassType };

/** Preference stored in settings. `system` follows the phone. */
export type ThemePreference = 'system' | GlassTheme;

export function resolveTheme(pref: ThemePreference, systemScheme: 'light' | 'dark' | null | undefined): GlassTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemScheme === 'dark' ? 'dark' : 'light';
}

// ---------------------------------------------------------------------------------------------------------------
// Blur

/** CSS backdrop radius (px) → expo-blur intensity (0..100). expo-blur's web shim maps intensity × 0.2 px, so the
 *  inverse keeps the preview and the native look equivalent. */
export const blurIntensity = (px: number) => Math.max(0, Math.min(100, Math.round(px / 0.2)));

export const blur = {
  layer: { intensity: blurIntensity(glassBlur.layer.blur), css: `blur(${glassBlur.layer.blur}px) saturate(${glassBlur.layer.saturate})` },
  strong: { intensity: blurIntensity(glassBlur.strong.blur), css: `blur(${glassBlur.strong.blur}px) saturate(${glassBlur.strong.saturate})` },
  scrim: { intensity: blurIntensity(glassBlur.scrim.blur), css: `blur(${glassBlur.scrim.blur}px)` },
} as const;

/** expo-blur tint per theme (the glass colour is painted on top, so the native tint stays neutral). */
export const blurTint = { light: 'light', dark: 'dark' } as const satisfies Record<GlassTheme, string>;

// ---------------------------------------------------------------------------------------------------------------
// Depth

export interface GlassDepth {
  /** Card: inner specular edge + soft drop shadow. */
  card: string;
  /** Hero card, sheets, the tab bar. */
  raised: string;
  /** Inner edge only (flat glass). */
  flat: string;
}

export function depth(t: GlassTheme): GlassDepth {
  const g = glassColors[t];
  return { card: `${g.inset}, ${g.shadow}`, raised: `${g.inset}, ${g.shadowLg}`, flat: g.inset };
}

// ---------------------------------------------------------------------------------------------------------------
// Motion

export const motion = {
  spring: glassMotion.spring,
  out: glassMotion.out,
  dur: glassMotion.dur,
  durFast: glassMotion.durFast,
  durSlow: glassMotion.durSlow,
  /** Per-block delay in the Ω assembly (ms × order 0..1). */
  blockStagger: glassMotion.blockStagger,
  driftPeriod: glassMotion.driftPeriod,
  parallax: glassMotion.parallax,
  /** List items rise in this many ms apart. */
  listStagger: 45,
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Type

export type GlassTypeRole = 'hero' | 'display' | 'title' | 'headline' | 'body' | 'callout' | 'label' | 'micro' | 'data';

export interface NativeTypeStyle {
  fontSize: number;
  lineHeight: number;
  fontWeight: '400' | '500' | '600' | '700' | '800';
  letterSpacing: number;
  fontFamily?: string;
  fontVariant?: ('tabular-nums')[];
  textTransform?: 'uppercase' | 'none';
}

/** RN font weights are strings in 100s; the CSS tokens use variable weights (650, 750). Round to the nearest face. */
export function nativeWeight(w: number): NativeTypeStyle['fontWeight'] {
  const r = Math.min(800, Math.max(400, Math.round(w / 100) * 100));
  return String(r) as NativeTypeStyle['fontWeight'];
}

/** System faces: undefined = SF Pro (iOS) / Roboto (Android) / the CSS system stack (web preview). */
export const fontFamilies = {
  sans: { ios: undefined, android: undefined, web: glassType.sans },
  mono: { ios: 'Menlo', android: 'monospace', web: glassType.mono },
} as const;

export function glassText(role: GlassTypeRole, platform: 'ios' | 'android' | 'web' | string): NativeTypeStyle {
  const [size, lh, weight, tracking] = glassType[role];
  const p = (platform === 'ios' || platform === 'android' || platform === 'web' ? platform : 'android') as 'ios' | 'android' | 'web';
  const mono = role === 'data';
  const family = mono ? fontFamilies.mono[p] : fontFamilies.sans[p];
  const s: NativeTypeStyle = {
    fontSize: size,
    lineHeight: Math.round(size * lh),
    fontWeight: nativeWeight(weight),
    letterSpacing: Number((tracking * size).toFixed(2)),
    fontVariant: ['tabular-nums'],
  };
  if (family) s.fontFamily = family;
  if (role === 'micro') s.textTransform = 'uppercase';
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Legacy bridge: the screens written for the printed system read `c.paper`, `c.ink` … The same mapping the CSS bridge
// in tokens.ts uses (--om-* → --g-*), so a screen that still says `c.ink` gets Glass text.

export interface LegacyColors {
  paper: string;
  paperRaised: string;
  paperSunk: string;
  ink: string;
  inkMuted: string;
  rule: string;
  ruleStrong: string;
  hatch: string;
  dotted: string;
  signal: string;
  onSignal: string;
  inverse: string;
  onInverse: string;
  focusRing: string;
  focusHalo: string;
  scrim: string;
  lens: string;
}

export function legacyColors(g: GlassColors): LegacyColors {
  return {
    paper: g.bg,
    paperRaised: g.glassStrong,
    paperSunk: g.fill2,
    ink: g.text,
    inkMuted: g.text2,
    rule: g.hair,
    ruleStrong: g.hairStrong,
    hatch: g.text3,
    dotted: g.text3,
    signal: g.signal,
    onSignal: '#111113',
    inverse: g.accent,
    onInverse: g.onAccent,
    focusRing: g.focus,
    focusHalo: 'transparent',
    scrim: g.scrim,
    lens: g.glassStrong,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Contrast helpers (used by the theme test; also handy at runtime for chart labels)

const parse = (c: string): [number, number, number, number] => {
  const hex = /^#([0-9a-f]{6})$/i.exec(c);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(c);
  if (!m) throw new Error(`unparseable colour ${c}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
};

/** Composite `top` (may be translucent) over an opaque `bottom`. */
export function over(top: string, bottom: string): string {
  const [r1, g1, b1, a] = parse(top);
  const [r2, g2, b2] = parse(bottom);
  const mix = (x: number, y: number) => Math.round(x * a + y * (1 - a));
  return `rgb(${mix(r1, r2)}, ${mix(g1, g2)}, ${mix(b1, b2)})`;
}

const lum = (c: string) => {
  const [r, g, b] = parse(c.startsWith('rgb(') ? c.replace('rgb(', 'rgba(').replace(')', ', 1)') : c).map((v, i) => (i < 3 ? v / 255 : v)) as [number, number, number, number];
  const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};

export function contrast(fg: string, bg: string): number {
  const a = lum(fg);
  const b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Add alpha to a #rrggbb colour. */
export function alpha(hex: string, a: number): string {
  const [r, g, b] = parse(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}
