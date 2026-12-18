/**
 * Colour semantics. Two environments with identical meaning:
 *  - paper    (light, website + docs default)
 *  - graphite (dark, extension + mobile default, follows the system setting)
 *
 * One accent only: `signal` (amber), for attention / risk. It is a FILL behind ink text, never a text colour
 * on the page ground. There is deliberately no green and no red in the system.
 *
 * Framework-free: no DOM, no React. Safe for React Native.
 */

export const THEMES = ['paper', 'graphite'] as const;
export type ThemeName = (typeof THEMES)[number];

export interface ColorTokens {
  /** Page ground. */
  paper: string;
  /** Raised printed surface: receipts, sheets, dialogs, the Core lens. */
  paperRaised: string;
  /** Recessed surface: index tabs, inputs, wells. */
  paperSunk: string;
  /** Primary text, final (inked) marks, solid buttons. */
  ink: string;
  /** Secondary text: labels, captions, units. Data-grade (>= 7:1 on every ground). */
  inkMuted: string;
  /** Hairline rules between rows (decorative, non-text). */
  rule: string;
  /** Strong rules: frames, input borders, outlined (ordinary wallet) shapes. >= 3:1 (UI component). */
  ruleStrong: string;
  /** Hatching for in-transit / pending marks. */
  hatch: string;
  /** Dotted outline for unknown / unavailable / stale. >= 3:1. */
  dotted: string;
  /** Amber, attention + risk only. Always a fill. */
  signal: string;
  /** Text and marks printed on `signal`. */
  onSignal: string;
  /** Inverse block (DEMO stamp, solid button, active tab). */
  inverse: string;
  onInverse: string;
  /** Focus ring (ink outline) and the ground-coloured gap between it and the control. Amber is never used for focus. */
  focusRing: string;
  focusHalo: string;
  /** Modal scrim. */
  scrim: string;
  /** Opaque lens of the Core (vault). */
  lens: string;
}

export const color: Readonly<Record<ThemeName, ColorTokens>> = {
  paper: {
    paper: '#F1EEE6',
    paperRaised: '#FAF8F3',
    paperSunk: '#E4E0D5',
    ink: '#141412',
    inkMuted: '#47443D',
    rule: '#CFCABD',
    ruleStrong: '#6F6B62',
    hatch: '#141412',
    dotted: '#6F6B62',
    signal: '#E8A33A',
    onSignal: '#141412',
    inverse: '#141412',
    onInverse: '#F1EEE6',
    focusRing: '#141412',
    focusHalo: '#F1EEE6',
    scrim: 'rgba(20, 20, 18, 0.42)',
    lens: '#FAF8F3',
  },
  graphite: {
    paper: '#121313',
    paperRaised: '#1A1B1B',
    paperSunk: '#222323',
    ink: '#E9E6DE',
    inkMuted: '#ABA89F',
    rule: '#343533',
    ruleStrong: '#8A8880',
    hatch: '#E9E6DE',
    dotted: '#8A8880',
    signal: '#F0B04A',
    onSignal: '#121313',
    inverse: '#E9E6DE',
    onInverse: '#121313',
    focusRing: '#E9E6DE',
    focusHalo: '#121313',
    scrim: 'rgba(0, 0, 0, 0.6)',
    lens: '#1D1E1E',
  },
};

/**
 * Every text/background (and UI/background) pair the system prints. The contrast test asserts each one.
 *  - `data`: amounts, hashes, blocks, times, stamps — >= 7:1
 *  - `body`: sentences and labels — >= 4.5:1
 *  - `ui`:   non-text marks that carry meaning (outlines, dotted, focus ring) — >= 3:1
 */
export type ContrastKind = 'data' | 'body' | 'ui';
export interface ContrastPair {
  fg: keyof ColorTokens;
  bg: keyof ColorTokens;
  kind: ContrastKind;
  use: string;
}

export const CONTRAST_MIN: Readonly<Record<ContrastKind, number>> = { data: 7, body: 4.5, ui: 3 };

export const contrastPairs: readonly ContrastPair[] = [
  { fg: 'ink', bg: 'paper', kind: 'data', use: 'amounts, rows, headings' },
  { fg: 'ink', bg: 'paperRaised', kind: 'data', use: 'receipt / review values' },
  { fg: 'ink', bg: 'paperSunk', kind: 'data', use: 'tabs, inputs' },
  { fg: 'ink', bg: 'lens', kind: 'data', use: 'Core lens value' },
  { fg: 'inkMuted', bg: 'paper', kind: 'data', use: 'units, captions, freshness' },
  { fg: 'inkMuted', bg: 'paperRaised', kind: 'data', use: 'receipt labels' },
  { fg: 'inkMuted', bg: 'paperSunk', kind: 'body', use: 'tab numbers, input hints' },
  { fg: 'inkMuted', bg: 'lens', kind: 'data', use: 'lens caption + unit' },
  { fg: 'onSignal', bg: 'signal', kind: 'data', use: 'finding marker number, risk label' },
  { fg: 'onInverse', bg: 'inverse', kind: 'data', use: 'DEMO stamp, solid button, open tab' },
  { fg: 'ruleStrong', bg: 'paper', kind: 'ui', use: 'outlined wallet shapes, field borders' },
  { fg: 'ruleStrong', bg: 'paperRaised', kind: 'ui', use: 'borders on sheets' },
  { fg: 'dotted', bg: 'paper', kind: 'ui', use: 'unknown / stale outline' },
  { fg: 'dotted', bg: 'lens', kind: 'ui', use: 'unknown lens rim' },
  { fg: 'hatch', bg: 'paper', kind: 'ui', use: 'pending hatching' },
  { fg: 'focusRing', bg: 'paper', kind: 'ui', use: 'focus outline' },
  { fg: 'focusRing', bg: 'paperRaised', kind: 'ui', use: 'focus outline on sheets' },
];
