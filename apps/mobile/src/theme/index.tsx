/**
 * Theme for the app: Omega Glass (apps/mobile/theme/glass.ts, mirrored from packages/design/src/glass/tokens.ts).
 * Light is the default; dark follows the phone or the toggle in Settings.
 *
 * `g` = Glass colour roles (use these in new code). `c` = the legacy printed-system names mapped onto Glass, so
 * every screen that still reads `c.ink` renders in Glass without a rewrite.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Platform, useColorScheme, type TextStyle } from 'react-native';
import { space, stroke, target, type TypeRoleName } from '@omega/design/tokens';
import { depth, glassColors, glassRadius, glassText, legacyColors, resolveTheme, type GlassColors, type GlassDepth, type GlassTheme, type GlassTypeRole, type LegacyColors, type ThemePreference } from '../../theme/glass';

export { space, stroke, target };
export const radius = glassRadius;
export type { TypeRoleName, GlassColors, GlassTheme, ThemePreference };
export type ColorTokens = LegacyColors;

/** Legacy role names → Glass roles (+ small per-role adjustments for a 390 pt phone). */
const ROLE: Record<TypeRoleName, { role: GlassTypeRole; size?: number; weight?: TextStyle['fontWeight']; lh?: number }> = {
  hero: { role: 'hero' },
  display: { role: 'display', size: 34, lh: 38 },
  title: { role: 'title', size: 28, lh: 32 },
  heading: { role: 'headline', size: 19, lh: 24 },
  label: { role: 'headline', size: 15.5, lh: 20, weight: '600' },
  bodyLg: { role: 'body', size: 17, lh: 24 },
  body: { role: 'body' },
  bodySm: { role: 'callout' },
  figure: { role: 'hero', size: 40, lh: 44 },
  dataLg: { role: 'data', size: 15, lh: 20 },
  data: { role: 'data' },
  micro: { role: 'micro' },
};

const cache = new Map<string, TextStyle>();
export function typeStyle(role: TypeRoleName): TextStyle {
  const hit = cache.get(role);
  if (hit) return hit;
  const r = ROLE[role];
  const base = glassText(r.role, Platform.OS);
  const s: { -readonly [K in keyof TextStyle]: TextStyle[K] } = { ...base };
  if (r.size) {
    s.fontSize = r.size;
    s.letterSpacing = base.letterSpacing === 0 ? 0 : Number(((base.letterSpacing / base.fontSize) * r.size).toFixed(2));
  }
  if (r.lh) s.lineHeight = r.lh;
  if (r.weight) s.fontWeight = r.weight;
  cache.set(role, s);
  return s;
}

/** Direct Glass roles for new components. */
export function gType(role: GlassTypeRole): TextStyle {
  const k = `g:${role}`;
  const hit = cache.get(k);
  if (hit) return hit;
  const s = glassText(role, Platform.OS) as TextStyle;
  cache.set(k, s);
  return s;
}

export interface Theme {
  name: GlassTheme;
  dark: boolean;
  g: GlassColors;
  c: LegacyColors;
  d: GlassDepth;
}

const make = (name: GlassTheme): Theme => ({ name, dark: name === 'dark', g: glassColors[name], c: legacyColors(glassColors[name]), d: depth(name) });
const THEMES: Record<GlassTheme, Theme> = { light: make('light'), dark: make('dark') };

const Ctx = createContext<Theme>(THEMES.light);

export function ThemeProvider({ preference, children }: { preference: ThemePreference; children: ReactNode }) {
  const scheme = useColorScheme();
  const name = resolveTheme(preference, scheme);
  const value = useMemo(() => THEMES[name], [name]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useTheme = () => useContext(Ctx);
export const themeFor = (name: GlassTheme) => THEMES[name];
