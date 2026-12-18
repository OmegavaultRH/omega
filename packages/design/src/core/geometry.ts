/**
 * OMEGA Core geometry. Pure, framework-free (no DOM, no React): consumed by the web SVG renderer and by
 * react-native-svg on mobile.
 *
 * The Core is a layered disc (outside → in):
 *   bezel  (orbit ticks + index)            r = 204
 *   wallet (translucent outline, ordinary)   r = 170
 *   track  (transit ring, perforated into 6° cells: ink = final share, hatch = pending, never ink before finality)   r = 129..147
 *   lens   (opaque, walled: the vault)       r = 112
 * Angles are degrees, 0 = 12 o'clock, clockwise. Coordinates are in a 520×520 viewBox centred on (0, 0).
 *
 * Value math is bigint. A final ratio is converted to an angle as a float, which is allowed (display only).
 */

export const CORE_VIEWBOX = 520;
export const CORE_R = {
  orbit: 238,
  bezel: 204,
  wallet: 170,
  trackOuter: 147,
  trackInner: 129,
  lens: 112,
} as const;

/** Smallest rendered disc the brief lens is designed for (extension popup: 262 px wrapper minus 2 × 62 px orbit room). */
export const LENS_BRIEF_MIN_DISC_PX = 138;
/**
 * Brief lens type, in viewBox units: one word plus one unit line. At 138 px the unit line prints at
 * 43 × 138 / 520 ≈ 11.4 px and the word at ≈ 22 px. The unit line is set in condensed Archivo (not mono) so
 * "NO VAULT" stays inside the lens chord.
 */
export const LENS_BRIEF = { word: 84, unit: 43, y: { word: 12, unit: 66 } } as const;
/** Printed size in CSS px of `units` viewBox units on a disc `discPx` wide. */
export const corePx = (units: number, discPx: number): number => (units * discPx) / CORE_VIEWBOX;
/** Floor for every brief line: 11 px on the smallest disc (≈ 41.5 units), rounded up. */
export const LENS_BRIEF_MIN_UNITS = 42;
/** Longest amount text printed in the brief lens (≈ prefix not counted). Longer amounts lose decimals or compact. */
export const LENS_BRIEF_AMOUNT_CHARS = 7;
/** Longest unit line; longer token symbols are cut with "…". */
export const LENS_BRIEF_UNIT_CHARS = 10;

/** Font sizes (viewBox units) for a brief lens: the word shrinks to fit the lens but never below the 11 px floor. */
export function briefTypeSizes(b: Pick<LensBrief, 'word' | 'amount' | 'truncated'>): { word: number; unit: number } {
  const len = b.word.length + (b.truncated ? 1 : 0);
  const perChar = b.amount ? 0.54 : 0.6;
  const fit = 200 / Math.max(1, len * perChar);
  return { word: Math.max(LENS_BRIEF_MIN_UNITS, Math.min(LENS_BRIEF.word, fit)), unit: LENS_BRIEF.unit };
}

/** Amount for the brief lens: at most LENS_BRIEF_AMOUNT_CHARS characters, truncated (never rounded up). */
export function briefAmount(raw: bigint, decimals: number, maxDecimals = 4): { text: string; truncated: boolean } {
  for (let dp = Math.min(maxDecimals, decimals); dp >= 0; dp--) {
    const f = formatFixed(raw, decimals, dp);
    if (f.text.length <= LENS_BRIEF_AMOUNT_CHARS) return f;
  }
  const int = raw / 10n ** BigInt(decimals);
  const steps: [bigint, string][] = [[10n ** 12n, 'T'], [10n ** 9n, 'B'], [10n ** 6n, 'M'], [10n ** 3n, 'K']];
  for (const [div, suffix] of steps) {
    if (int >= div) {
      const whole = int / div;
      const tenth = ((int % div) * 10n) / div;
      return { text: whole >= 100n ? `${whole}${suffix}` : `${whole}.${tenth}${suffix}`, truncated: true };
    }
  }
  return { text: int.toString(), truncated: true };
}

/** Minimum arc a pending operation occupies so it is never invisible (it is labelled, not measured, below this). */
export const MIN_PENDING_DEG = 8;
/** Gap between adjacent track segments. */
export const SEGMENT_GAP_DEG = 1.5;

// ---------------------------------------------------------------------------------------------------------------
// Input

export interface AmountLike {
  raw: bigint;
  decimals: number;
  symbol: string;
}
/** A balance we could not read. Never rendered as zero. `symbol` lets the lens still print the unit. */
export interface UnknownBalance {
  unknown: true;
  symbol?: string;
  reason?: string;
}
export type BalanceInput = AmountLike | UnknownBalance | 'unknown' | undefined;

export type PendingKind = 'deposit' | 'withdraw' | 'send' | 'swap' | 'bridge' | 'other';
export type PendingStage = 'signed' | 'submitted' | 'included' | 'confirming' | 'bridging';
export interface PendingOp {
  id: string;
  kind: PendingKind;
  /** Base units of the vault asset. `undefined` = unknown amount (drawn dotted, never as zero). */
  amountRaw: bigint | undefined;
  stage: PendingStage;
}

export type FindingSeverity = 'info' | 'warning' | 'high';
export interface Finding {
  id: string;
  severity: FindingSeverity;
  targetSide: 'wallet' | 'vault';
  label: string;
  /** Destination the marker links to. Defaults to 'security' when present. */
  destinationId?: string;
}

export interface Destination {
  id: string;
  label: string;
  hint?: string;
}

export const CORE_STATES = ['demo', 'disconnected', 'no-vault', 'active', 'pending', 'final', 'risk', 'unsupported', 'stale'] as const;
export type CoreState = (typeof CORE_STATES)[number];

export interface CoreInput {
  vaultBalance?: BalanceInput;
  walletBalance?: BalanceInput;
  pending: readonly PendingOp[];
  findings: readonly Finding[];
  destinations: readonly Destination[];
  /** Index into `destinations`, or -1 / undefined for none. */
  focusedIndex?: number;
  state: CoreState;
  /** Age of the data in seconds (used by `stale`, printed in the lens). */
  staleSeconds?: number;
  /** Block that finalized the last operation (printed in `final`). */
  finalBlock?: bigint;
  /** Vault name for the summary ("Vault Ω-01"). */
  vaultName?: string;
  /** Fractional digits printed in the lens (truncated, never rounded up). Default 4. */
  lensDecimals?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Output

export type SegmentStyle = 'ink' | 'hatch' | 'dotted' | 'outline' | 'walls';
export type Ring = 'track' | 'wallet' | 'lens' | 'bezel';

export interface ArcSegment {
  id: string;
  ring: Ring;
  /** degrees, 0 = top, clockwise; end > start; a full ring is 0..360 */
  start: number;
  end: number;
  innerR: number;
  outerR: number;
  style: SegmentStyle;
  /** What this segment means, for tooltips / debugging. */
  meaning: string;
  /** Pending op or finding this segment represents. */
  refId?: string;
}

export interface OrbitLabel {
  id: string;
  label: string;
  hint?: string;
  angle: number;
  x: number;
  y: number;
  /** Which side of the disc the label sits on, for text alignment. */
  side: 'left' | 'right' | 'top' | 'bottom';
  focused: boolean;
  /** Finding marker numbers linked to this destination. */
  markers: number[];
}

export interface FindingMarker {
  /** 1-based, printed in the marker. */
  n: number;
  findingId: string;
  severity: FindingSeverity;
  side: 'wallet' | 'vault';
  angle: number;
  x: number;
  y: number;
  /** End of the leader line (towards the linked orbit label). */
  leaderX: number;
  leaderY: number;
  destinationId: string | undefined;
  label: string;
}

export interface LensLine {
  role: 'caption' | 'value' | 'unit' | 'note' | 'stamp';
  text: string;
}

export interface LensBrief {
  /** One word or an amount ("None", "—", "?", "MOVING", "2.9000"). */
  word: string;
  /** True when `word` is an amount (tabular figures) rather than a word. */
  amount: boolean;
  /** Digits were dropped from the amount: renderers print a leading ≈. */
  truncated: boolean;
  /** One unit line ("NO VAULT", "NOT READ", "UNKNOWN", "IN TRANSIT", the token symbol). */
  unit: string;
  /** Mandatory stamp, printed under the disc (not inside it). */
  stamp?: { kind: 'demo' | 'stale' | 'unknown'; text: string; detail?: string };
}

export interface Lens {
  caption: string;
  /** ALWAYS present. 'Unknown' when unknown. Never '0' for unknown. */
  value: string;
  /** ALWAYS present. */
  unit: string;
  note?: string;
  /** Short note for compact discs (popup / phone): 'NOT FINAL' or 'FINAL'. The full note stays in rows/summary. */
  noteShort?: string;
  stamp?: string;
  /** True when digits were dropped from the printed value. */
  truncated: boolean;
  lines: LensLine[];
  /** Lens rim: walls (vault exists), dotted (unknown / none / unsupported). */
  rim: 'walls' | 'dotted';
  /**
   * Two-line form for very small discs (popup at ~140 px): one word plus one unit line, nothing else inside the
   * disc. Present for EVERY state. `stamp` (DEMO, STALE · 4 MIN, UNSUPPORTED NETWORK) is mandatory: renderers
   * print it as a stamp row directly under the disc, never shrunk inside it. Renderers must keep the full lens in
   * the accessible name and the text view. Sizes: `briefTypeSizes()`.
   */
  brief?: LensBrief;
}

export interface TextRow {
  key: string;
  label: string;
  value: string;
}

export interface CoreGeometry {
  state: CoreState;
  segments: ArcSegment[];
  orbit: OrbitLabel[];
  markers: FindingMarker[];
  lens: Lens;
  /** Caption printed along the wallet ring. */
  walletCaption: string;
  /** Bezel index rotation (degrees) pointing at the focused destination, 0 when none. */
  bezelRotation: number;
  /** True only in `final`: the renderer may play the one-time closure draw. */
  closure: boolean;
  /** True when there is any hatched segment (renderer may run the 15 fps drift). */
  hasHatch: boolean;
  summary: string;
  rows: TextRow[];
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

export function isKnown(b: BalanceInput): b is AmountLike {
  return typeof b === 'object' && b !== null && 'raw' in b && typeof b.raw === 'bigint';
}

export function symbolOf(b: BalanceInput): string | undefined {
  if (typeof b === 'object' && b !== null) return b.symbol;
  return undefined;
}

/** Point on a circle. 0° = top, clockwise. */
export function polar(r: number, deg: number): { x: number; y: number } {
  const a = ((deg - 90) * Math.PI) / 180;
  return { x: round2(r * Math.cos(a)), y: round2(r * Math.sin(a)) };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Format base units with `maxDecimals` fixed fractional digits, truncated toward zero (never rounds up), grouped
 * with commas. Pure bigint; no floats.
 */
export function formatFixed(raw: bigint, decimals: number, maxDecimals = 4): { text: string; truncated: boolean } {
  if (raw < 0n) throw new RangeError('negative amount');
  const s = raw.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const fracFull = decimals > 0 ? s.slice(s.length - decimals) : '';
  const shown = Math.min(maxDecimals, decimals);
  const frac = fracFull.slice(0, shown).padEnd(Math.min(maxDecimals, Math.max(decimals, 0)), '0');
  const truncated = /[1-9]/.test(fracFull.slice(shown));
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return { text: frac.length ? `${grouped}.${frac}` : grouped, truncated };
}

/**
 * Angle (degrees) for `part / whole` of a 360° ring, computed with bigint ratio math at 1/1000° resolution.
 * Returns 0 for whole = 0.
 */
export function ratioToDegrees(part: bigint, whole: bigint, span = 360): number {
  if (whole <= 0n || part <= 0n) return 0;
  const milli = (part * BigInt(Math.round(span * 1000))) / whole;
  return Number(milli) / 1000;
}

function sideOf(deg: number): OrbitLabel['side'] {
  const d = ((deg % 360) + 360) % 360;
  if (d < 25 || d > 335) return 'top';
  if (d > 155 && d < 205) return 'bottom';
  return d < 180 ? 'right' : 'left';
}

/** Orbit angles: evenly spaced, starting at the top. Five destinations → 0, 72, 144, 216, 288. */
export function orbitAngles(n: number): number[] {
  return Array.from({ length: n }, (_, i) => round2((i * 360) / Math.max(n, 1)));
}

const KIND_WORD: Record<PendingKind, string> = {
  deposit: 'Deposit',
  withdraw: 'Withdrawal',
  send: 'Send',
  swap: 'Swap',
  bridge: 'Bridge',
  other: 'Operation',
};
const STATE_WORD: Record<CoreState, string> = {
  demo: 'Practice mode, made-up numbers, no wallet',
  disconnected: 'Wallet not connected',
  'no-vault': 'Connected, no vault yet',
  active: 'Active',
  pending: 'Something is still on its way, not confirmed yet',
  final: 'Confirmed',
  risk: 'Something needs a look',
  unsupported: 'Unsupported network',
  stale: 'Numbers are out of date',
};

export function describeAge(seconds: number | undefined): string {
  if (seconds === undefined) return 'age unknown';
  if (seconds < 60) return `${Math.max(0, Math.floor(seconds))} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h`;
}

function balanceText(b: BalanceInput, dp: number): string {
  if (isKnown(b)) return `${formatFixed(b.raw, b.decimals, Math.max(dp, 0)).text} ${b.symbol}`;
  const sym = symbolOf(b);
  return sym ? `Unknown (${sym})` : 'Unknown';
}

// ---------------------------------------------------------------------------------------------------------------
// Main

export function computeCoreGeometry(input: CoreInput): CoreGeometry {
  const { state } = input;
  const dp = input.lensDecimals ?? 4;
  const vault = input.vaultBalance;
  const wallet = input.walletBalance;
  const hasVault = state !== 'no-vault';
  const vaultKnown = hasVault && isKnown(vault) && state !== 'unsupported';
  const walletConnected = state !== 'disconnected' && state !== 'demo';
  const walletKnown = walletConnected && isKnown(wallet) && state !== 'unsupported';
  const stale = state === 'stale';
  const segments: ArcSegment[] = [];
  const unitSym = symbolOf(vault) ?? symbolOf(wallet) ?? '';

  // ---- wallet ring: open outline (ordinary) or dotted (unknown / disconnected)
  segments.push({
    id: 'wallet',
    ring: 'wallet',
    start: 0,
    end: 360,
    innerR: CORE_R.wallet,
    outerR: CORE_R.wallet,
    style: walletKnown && !stale ? 'outline' : 'dotted',
    meaning: walletKnown ? 'Everyday wallet (not protected)' : 'Wallet unknown or not connected',
  });

  // ---- lens: walls when a vault exists and is known; dotted otherwise
  segments.push({
    id: 'lens',
    ring: 'lens',
    start: 0,
    end: 360,
    innerR: 0,
    outerR: CORE_R.lens,
    style: vaultKnown && !stale ? 'walls' : 'dotted',
    meaning: vaultKnown ? 'Vault (protected)' : hasVault ? 'Vault balance unknown' : 'No vault',
  });

  // ---- track: final share in ink, pending ops hatched (or dotted when their amount is unknown)
  const pending = state === 'unsupported' ? [] : input.pending;
  const track = { innerR: CORE_R.trackInner, outerR: CORE_R.trackOuter };
  const vaultRaw = vaultKnown ? (vault as AmountLike).raw : 0n;
  const knownPending = pending.filter((p) => p.amountRaw !== undefined && p.amountRaw > 0n);
  const pendingSum = knownPending.reduce((a, p) => a + (p.amountRaw as bigint), 0n);
  const unknownCount = pending.length - knownPending.length;

  if (pending.length === 0) {
    if (vaultKnown && vaultRaw > 0n) {
      segments.push({ id: 'track-final', ring: 'track', start: 0, end: 360, ...track, style: stale ? 'dotted' : 'ink', meaning: stale ? 'Final balance, data stale' : 'Final, on chain' });
    } else {
      segments.push({ id: 'track-empty', ring: 'track', start: 0, end: 360, ...track, style: vaultKnown ? 'outline' : 'dotted', meaning: vaultKnown ? 'Empty vault' : 'Unknown' });
    }
  } else {
    // Pending arcs are drawn centred on the bottom (180°), the final share fills the rest.
    const whole = vaultRaw + pendingSum;
    const pendingDegs = pending.map((p) => {
      if (p.amountRaw === undefined || p.amountRaw <= 0n) return MIN_PENDING_DEG;
      const d = vaultKnown && whole > 0n ? ratioToDegrees(p.amountRaw, whole) : 360 / Math.max(pending.length, 1);
      return Math.max(MIN_PENDING_DEG, d);
    });
    const gaps = SEGMENT_GAP_DEG * (pending.length + (vaultRaw > 0n ? 1 : 0));
    let total = pendingDegs.reduce((a, b) => a + b, 0);
    const room = 360 - gaps - (vaultRaw > 0n ? MIN_PENDING_DEG : 0);
    if (total > room) {
      const k = room / total;
      for (let i = 0; i < pendingDegs.length; i++) pendingDegs[i] = pendingDegs[i]! * k;
      total = room;
    }
    let a = 180 - total / 2 - (SEGMENT_GAP_DEG * (pending.length - 1)) / 2;
    const pStart = a;
    pending.forEach((p, i) => {
      const d = pendingDegs[i]!;
      const unknownAmt = p.amountRaw === undefined || p.amountRaw <= 0n;
      segments.push({
        id: `track-pending-${p.id}`,
        ring: 'track',
        start: round2(a),
        end: round2(a + d),
        ...track,
        style: unknownAmt ? 'dotted' : 'hatch',
        meaning: `${KIND_WORD[p.kind]} ${p.stage}, not final`,
        refId: p.id,
      });
      a += d + SEGMENT_GAP_DEG;
    });
    const pEnd = a - SEGMENT_GAP_DEG;
    if (vaultKnown && vaultRaw > 0n) {
      segments.push({
        id: 'track-final',
        ring: 'track',
        start: round2(pEnd + SEGMENT_GAP_DEG),
        end: round2(pStart - SEGMENT_GAP_DEG + 360),
        ...track,
        style: stale ? 'dotted' : 'ink',
        meaning: 'Final, on chain (excludes pending)',
      });
    } else if (!vaultKnown) {
      segments.push({ id: 'track-unknown', ring: 'track', start: round2(pEnd + SEGMENT_GAP_DEG), end: round2(pStart - SEGMENT_GAP_DEG + 360), ...track, style: 'dotted', meaning: 'Vault balance unknown' });
    }
    void unknownCount;
  }

  // ---- orbit labels
  const angles = orbitAngles(input.destinations.length);
  const focusedIndex = input.focusedIndex ?? -1;
  const securityId = input.destinations.find((d) => d.id === 'security')?.id;

  // ---- findings → numbered markers, placed on the side they concern, near their destination
  const findings = state === 'unsupported' ? [] : input.findings;
  const markers: FindingMarker[] = findings.map((f, i) => {
    const destId = f.destinationId ?? securityId;
    const di = input.destinations.findIndex((d) => d.id === destId);
    const base = di >= 0 ? angles[di]! : 135;
    const sameDest = findings.slice(0, i).filter((g) => (g.destinationId ?? securityId) === destId).length;
    const angle = round2(base + (sameDest % 2 === 0 ? 1 : -1) * Math.ceil(sameDest / 2) * 13);
    const r = f.targetSide === 'wallet' ? CORE_R.wallet : CORE_R.lens - 4;
    const p = polar(r, angle);
    const lp = polar(CORE_R.bezel + 12, base);
    return {
      n: i + 1,
      findingId: f.id,
      severity: f.severity,
      side: f.targetSide,
      angle,
      x: p.x,
      y: p.y,
      leaderX: lp.x,
      leaderY: lp.y,
      destinationId: destId,
      label: f.label,
    };
  });

  const orbit: OrbitLabel[] = input.destinations.map((d, i) => {
    const angle = angles[i]!;
    const p = polar(CORE_R.orbit, angle);
    return {
      id: d.id,
      label: d.label,
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
      angle,
      x: p.x,
      y: p.y,
      side: sideOf(angle),
      focused: i === focusedIndex,
      markers: markers.filter((m) => m.destinationId === d.id).map((m) => m.n),
    };
  });

  // ---- lens text (value + unit ALWAYS present)
  const lens = buildLens(input, { hasVault, vaultKnown, unitSym, dp, pendingSum, knownPending: knownPending.length, unknownPending: pending.length - knownPending.length });

  // ---- wallet caption
  let walletCaption: string;
  if (state === 'unsupported') walletCaption = 'WALLET · UNSUPPORTED NETWORK';
  else if (!walletConnected) walletCaption = state === 'demo' ? 'WALLET · NOT CONNECTED · DEMO' : 'WALLET · NOT CONNECTED';
  else if (walletKnown) walletCaption = `EVERYDAY WALLET · ${balanceText(wallet, dp)}${stale ? ' · OUT OF DATE' : ''}`;
  else walletCaption = `EVERYDAY WALLET · UNKNOWN`;

  const geometry: CoreGeometry = {
    state,
    segments,
    orbit,
    markers,
    lens,
    walletCaption,
    bezelRotation: focusedIndex >= 0 && focusedIndex < angles.length ? angles[focusedIndex]! : 0,
    closure: state === 'final' && segments.some((s) => s.style === 'ink'),
    hasHatch: segments.some((s) => s.style === 'hatch'),
    summary: '',
    rows: [],
  };
  geometry.rows = buildRows(input, geometry, { vaultKnown, walletKnown, walletConnected, hasVault, dp });
  geometry.summary = buildSummary(input, geometry);
  return geometry;
}

function buildLens(
  input: CoreInput,
  c: { hasVault: boolean; vaultKnown: boolean; unitSym: string; dp: number; pendingSum: bigint; knownPending: number; unknownPending: number },
): Lens {
  const { state } = input;
  let caption: string;
  let value: string;
  let unit: string;
  let note: string | undefined;
  let noteShort: string | undefined;
  let stamp: string | undefined;
  let truncated = false;
  let brief: LensBrief | undefined;

  if (state === 'unsupported') {
    caption = 'UNSUPPORTED NETWORK';
    value = 'Unknown';
    unit = c.unitSym || 'NO READING';
    note = 'Switch to a supported network';
  } else if (!c.hasVault) {
    caption = 'NO VAULT';
    value = 'None';
    unit = 'NOTHING PROTECTED YET';
  } else if (c.vaultKnown) {
    const v = input.vaultBalance as AmountLike;
    const f = formatFixed(v.raw, v.decimals, c.dp);
    caption = state === 'demo' ? 'DEMO VAULT · PROTECTED' : 'PROTECTED';
    value = f.text;
    truncated = f.truncated;
    unit = v.symbol;
    if (c.knownPending + c.unknownPending > 0) {
      const amt = c.knownPending > 0 ? `+${formatFixed(c.pendingSum, v.decimals, c.dp).text} ${v.symbol}` : 'Amount unknown';
      note = `${amt} · NOT CONFIRMED YET`;
      noteShort = 'WAITING';
    } else if (state === 'final' && input.finalBlock !== undefined) {
      note = `CONFIRMED · BLOCK ${input.finalBlock.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
      noteShort = 'CONFIRMED';
    }
  } else {
    caption = state === 'disconnected' ? 'VAULT · NOT LOADED' : 'VAULT · UNKNOWN';
    value = 'Unknown';
    unit = c.unitSym || 'BALANCE';
  }
  if (state === 'stale') {
    stamp = `OUT OF DATE · ${describeAge(input.staleSeconds).toUpperCase()}`;
  } else if (state === 'demo') {
    stamp = 'DEMO';
  } else if (state === 'unsupported') {
    stamp = 'UNKNOWN';
  } else if (value === 'Unknown') {
    stamp = 'UNKNOWN';
  }
  brief = buildBrief(input, c, { value, unit, stamp });
  const lines: LensLine[] = [
    { role: 'caption', text: caption },
    { role: 'value', text: value },
    { role: 'unit', text: unit },
  ];
  if (note) lines.push({ role: 'note', text: note });
  if (stamp) lines.push({ role: 'stamp', text: stamp });
  return {
    caption,
    value,
    unit,
    ...(note !== undefined ? { note } : {}),
    ...(noteShort !== undefined ? { noteShort } : {}),
    ...(stamp !== undefined ? { stamp } : {}),
    truncated,
    lines,
    rim: c.vaultKnown && state !== 'stale' ? 'walls' : 'dotted',
    ...(brief !== undefined ? { brief } : {}),
  };
}

function buildBrief(
  input: CoreInput,
  c: { hasVault: boolean; vaultKnown: boolean; unitSym: string; dp: number; knownPending: number; unknownPending: number },
  full: { value: string; unit: string; stamp: string | undefined },
): LensBrief {
  const { state } = input;
  const cut = (u: string) => (u.length > LENS_BRIEF_UNIT_CHARS ? `${u.slice(0, LENS_BRIEF_UNIT_CHARS - 1)}…` : u);
  let stamp: LensBrief['stamp'];
  if (state === 'demo') stamp = { kind: 'demo', text: 'DEMO' };
  else if (state === 'stale') stamp = { kind: 'stale', text: full.stamp ?? 'OUT OF DATE', detail: describeAge(input.staleSeconds).toUpperCase() };
  else if (state === 'unsupported') stamp = { kind: 'unknown', text: 'UNKNOWN · UNSUPPORTED NETWORK', detail: 'UNSUPPORTED NETWORK' };
  const withStamp = (b: Omit<LensBrief, 'stamp'>): LensBrief => (stamp ? { ...b, stamp } : b);
  if (state === 'unsupported') return withStamp({ word: '?', amount: false, truncated: false, unit: 'NETWORK' });
  if (!c.hasVault) return withStamp({ word: 'None', amount: false, truncated: false, unit: 'NO VAULT' });
  if (!c.vaultKnown) {
    return state === 'disconnected'
      ? withStamp({ word: '…', amount: false, truncated: false, unit: 'NOT LOADED' })
      : withStamp({ word: '?', amount: false, truncated: false, unit: 'UNKNOWN' });
  }
  if (c.knownPending + c.unknownPending > 0) return withStamp({ word: 'Moving', amount: false, truncated: false, unit: 'ON ITS WAY' });
  const v = input.vaultBalance as AmountLike;
  const a = briefAmount(v.raw, v.decimals, c.dp);
  return withStamp({ word: a.text, amount: true, truncated: a.truncated, unit: cut(v.symbol) });
}

function buildRows(
  input: CoreInput,
  g: CoreGeometry,
  c: { vaultKnown: boolean; walletKnown: boolean; walletConnected: boolean; hasVault: boolean; dp: number },
): TextRow[] {
  const rows: TextRow[] = [];
  rows.push({ key: 'state', label: 'State', value: STATE_WORD[input.state] });
  rows.push({
    key: 'vault',
    label: 'Vault (protected)',
    value: !c.hasVault ? 'No vault' : c.vaultKnown ? `${g.lens.value} ${g.lens.unit}${g.lens.truncated ? ' (truncated)' : ''}` : 'Unknown',
  });
  rows.push({
    key: 'wallet',
    label: 'Wallet (ordinary, not protected)',
    value: input.state === 'unsupported' ? 'Unknown' : !c.walletConnected ? 'Not connected' : c.walletKnown ? balanceText(input.walletBalance, c.dp) : 'Unknown',
  });
  const pending = input.state === 'unsupported' ? [] : input.pending;
  const sym = symbolOf(input.vaultBalance) ?? '';
  const dec = isKnown(input.vaultBalance) ? input.vaultBalance.decimals : undefined;
  pending.forEach((p, i) => {
    const amt = p.amountRaw === undefined ? 'amount unknown' : dec !== undefined ? `${formatFixed(p.amountRaw, dec, c.dp).text} ${sym}` : `${p.amountRaw.toString()} base units`;
    rows.push({ key: `pending-${p.id}`, label: `Pending ${i + 1}`, value: `${KIND_WORD[p.kind]} ${amt} · ${p.stage} · not final` });
  });
  g.markers.forEach((m) => {
    rows.push({ key: `finding-${m.findingId}`, label: `Finding ${m.n}`, value: `${m.label} (${m.side === 'wallet' ? 'connected wallet' : 'vault'}, ${m.severity})` });
  });
  if (input.state === 'final' && input.finalBlock !== undefined) rows.push({ key: 'final', label: 'Finalized at block', value: input.finalBlock.toString() });
  if (input.state === 'stale') rows.push({ key: 'freshness', label: 'Freshness', value: `Stale, last updated ${describeAge(input.staleSeconds)} ago` });
  if (input.state === 'demo') rows.push({ key: 'demo', label: 'Data', value: 'Demo data. Not a real balance.' });
  return rows;
}

function buildSummary(input: CoreInput, g: CoreGeometry): string {
  const name = input.vaultName ?? 'Omega Core';
  const parts = [`${name}. ${STATE_WORD[input.state]}.`];
  for (const r of g.rows) if (r.key !== 'state') parts.push(`${r.label}: ${r.value}.`);
  if (g.markers.length) parts.push(`Open ${g.orbit.find((o) => o.markers.length)?.label ?? 'Security'} to review.`);
  return parts.join(' ');
}

// ---------------------------------------------------------------------------------------------------------------
// SVG path helpers (strings, framework-free; usable from react-native-svg too)

/** Annular sector path. For a full ring (span ≥ 359.99) returns two closed circles (even-odd). */
export function sectorPath(innerR: number, outerR: number, start: number, end: number): string {
  const span = end - start;
  if (span >= 359.99) {
    const ring = (r: number) => `M ${-r} 0 A ${r} ${r} 0 1 0 ${r} 0 A ${r} ${r} 0 1 0 ${-r} 0 Z`;
    return innerR > 0 ? `${ring(outerR)} ${ring(innerR)}` : ring(outerR);
  }
  const large = span > 180 ? 1 : 0;
  const o0 = polar(outerR, start);
  const o1 = polar(outerR, end);
  if (innerR <= 0) return `M 0 0 L ${o0.x} ${o0.y} A ${outerR} ${outerR} 0 ${large} 1 ${o1.x} ${o1.y} Z`;
  const i1 = polar(innerR, end);
  const i0 = polar(innerR, start);
  return `M ${o0.x} ${o0.y} A ${outerR} ${outerR} 0 ${large} 1 ${o1.x} ${o1.y} L ${i1.x} ${i1.y} A ${innerR} ${innerR} 0 ${large} 0 ${i0.x} ${i0.y} Z`;
}

/** Open arc path along radius r (for strokes, closure draw, text paths). */
export function arcPath(r: number, start: number, end: number, counterClockwise = false): string {
  const span = Math.abs(end - start);
  if (span >= 359.99) return `M 0 ${-r} A ${r} ${r} 0 1 1 0 ${r} A ${r} ${r} 0 1 1 0 ${-r}`;
  const p0 = polar(r, start);
  const p1 = polar(r, end);
  return `M ${p0.x} ${p0.y} A ${r} ${r} 0 ${span > 180 ? 1 : 0} ${counterClockwise ? 0 : 1} ${p1.x} ${p1.y}`;
}

/** Perforation angles: the track is printed as 60 cells of 6°, like the unit lattice. Display only. */
export const TRACK_CELL_DEG = 6;
export function trackPerforations(): { x1: number; y1: number; x2: number; y2: number }[] {
  const out = [];
  for (let a = 0; a < 360; a += TRACK_CELL_DEG) {
    const p0 = polar(CORE_R.trackInner - 1, a);
    const p1 = polar(CORE_R.trackOuter + 1, a);
    out.push({ x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y });
  }
  return out;
}

/** 120 bezel ticks (every 3°), majors every 30°. */
export function bezelTicks(): { x1: number; y1: number; x2: number; y2: number; major: boolean }[] {
  const out = [];
  for (let i = 0; i < 120; i++) {
    const a = i * 3;
    const major = i % 10 === 0;
    const len = major ? 12 : i % 5 === 0 ? 8 : 5;
    const p0 = polar(CORE_R.bezel - len, a);
    const p1 = polar(CORE_R.bezel, a);
    out.push({ x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y, major });
  }
  return out;
}
