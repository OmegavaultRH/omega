/** Spacing, radii, z-layers, breakpoints. Framework-free. */

/** 4 px base grid with a 2 px half-step for hairline offsets. Keys are pixel values. */
export const space = {
  0: 0,
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
  12: 48,
  16: 64,
  20: 80,
} as const;
export type SpaceKey = keyof typeof space;

/** Printed matter: corners are square. 1–2 px only to soften hairline joins; `round` is for discs and markers. */
export const radius = {
  none: 0,
  hair: 1,
  sm: 2,
  round: 9999,
} as const;

/** Rule weights (px). `walls` is the vault's double rule: two `rule` lines separated by `wallsGap`. */
export const stroke = {
  hair: 1,
  rule: 1.5,
  strong: 2,
  walls: 1.5,
  wallsGap: 3,
} as const;

export const z = {
  base: 0,
  raised: 10,
  sticky: 100,
  sheet: 400,
  dialog: 500,
  palette: 600,
  toast: 700,
} as const;

/** Min-widths (px). `popup` is the MV3 popup width range; the Core and strip are designed at 360–420. */
export const breakpoint = {
  popup: 360,
  phone: 390,
  popupMax: 420,
  tablet: 768,
  desktop: 1024,
  wide: 1440,
} as const;

/** Minimum pointer target (px). */
export const target = { min: 44, compact: 32 } as const;
