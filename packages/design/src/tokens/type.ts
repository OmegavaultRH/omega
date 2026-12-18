/**
 * Type. Archivo (variable: wght 100–900, wdth 62–125) for display and UI; IBM Plex Mono for every amount, hash,
 * block and time (tabular figures). Both SIL OFL 1.1, bundled locally (see design/ASSETS.md).
 */

export const fontFamily = {
  /** Display and UI. Width is set per role through `font-stretch`. */
  sans: "'Archivo Variable', 'Archivo', 'Helvetica Neue', Arial, sans-serif",
  /** Data. */
  mono: "'IBM Plex Mono', ui-monospace, 'SF Mono', Menlo, monospace",
} as const;

/** React Native has no `font-stretch`; mobile maps roles to static instances named here. */
export const nativeFontFace = {
  display: 'Archivo-CondensedSemiBold',
  ui: 'Archivo-Regular',
  uiStrong: 'Archivo-Medium',
  mono: 'IBMPlexMono-Regular',
  monoStrong: 'IBMPlexMono-Medium',
} as const;

export interface TypeRole {
  family: keyof typeof fontFamily;
  /** px */
  size: number;
  /** unitless */
  lineHeight: number;
  weight: number;
  /** font-stretch %, Archivo only (62–125). */
  width?: number;
  /** em */
  tracking: number;
  uppercase?: boolean;
  tabular?: boolean;
}

/**
 * Roles, not sizes. Display roles are condensed uppercase (press type); text is normal width sentence case;
 * data is mono tabular. Minimum printed size is 11 px (mono micro labels).
 */
export const typeRole = {
  hero: { family: 'sans', size: 124, lineHeight: 0.9, weight: 640, width: 62, tracking: -0.01, uppercase: true },
  display: { family: 'sans', size: 64, lineHeight: 0.94, weight: 620, width: 64, tracking: -0.005, uppercase: true },
  title: { family: 'sans', size: 32, lineHeight: 1.0, weight: 600, width: 68, tracking: 0.005, uppercase: true },
  heading: { family: 'sans', size: 22, lineHeight: 1.05, weight: 600, width: 72, tracking: 0.01, uppercase: true },
  label: { family: 'sans', size: 17, lineHeight: 1.0, weight: 560, width: 75, tracking: 0.02, uppercase: true },
  bodyLg: { family: 'sans', size: 17, lineHeight: 1.45, weight: 400, width: 100, tracking: 0 },
  body: { family: 'sans', size: 15, lineHeight: 1.45, weight: 400, width: 100, tracking: 0 },
  bodySm: { family: 'sans', size: 14, lineHeight: 1.4, weight: 400, width: 100, tracking: 0 },
  figure: { family: 'sans', size: 44, lineHeight: 1.0, weight: 380, width: 88, tracking: -0.01, tabular: true },
  dataLg: { family: 'mono', size: 15, lineHeight: 1.35, weight: 500, tracking: 0, tabular: true },
  data: { family: 'mono', size: 13, lineHeight: 1.35, weight: 400, tracking: 0, tabular: true },
  micro: { family: 'mono', size: 11, lineHeight: 1.3, weight: 500, tracking: 0.06, uppercase: true, tabular: true },
} as const satisfies Record<string, TypeRole>;
export type TypeRoleName = keyof typeof typeRole;
