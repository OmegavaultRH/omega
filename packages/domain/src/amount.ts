/**
 * Exact amounts. Every value is a `bigint` in base units; decimals travel with it.
 * No JS `number` is ever used for value math in this module.
 */

export const UINT256_MAX = (1n << 256n) - 1n;
/** ERC-20 `decimals()` is a uint8; we reject anything above this to avoid absurd scaling. */
export const MAX_DECIMALS = 255;

export interface Amount {
  /** Base units (e.g. wei). Never negative. */
  readonly raw: bigint;
  readonly decimals: number;
  readonly symbol: string;
  /** Stable asset identifier, see `assetIdOf` in ./asset.ts (`<chainId>:<address|native>`). */
  readonly assetId: string;
}

export type AmountLocale = 'en' | 'de' | 'sv';

interface LocaleSeparators {
  decimal: string;
  /** Accepted grouping characters when parsing. The first one is used when formatting. */
  group: readonly string[];
}

const THIN_SPACE = ' ';
const NARROW_NBSP = ' ';
const NBSP = ' ';

export const LOCALE_SEPARATORS: Readonly<Record<AmountLocale, LocaleSeparators>> = {
  en: { decimal: '.', group: [','] },
  de: { decimal: ',', group: ['.'] },
  sv: { decimal: ',', group: [THIN_SPACE, NARROW_NBSP, NBSP, ' '] },
};

export type AmountErrorCode =
  | 'empty'
  | 'invalid_character'
  | 'exponent_not_allowed'
  | 'negative_not_allowed'
  | 'multiple_decimal_separators'
  | 'misplaced_group_separator'
  | 'too_many_decimals'
  | 'overflow'
  | 'invalid_decimals'
  | 'asset_mismatch'
  | 'underflow';

export class AmountError extends Error {
  readonly code: AmountErrorCode;
  constructor(code: AmountErrorCode, message: string) {
    super(message);
    this.name = 'AmountError';
    this.code = code;
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new AmountError('invalid_decimals', `decimals must be an integer in [0, ${MAX_DECIMALS}]`);
  }
}

export interface ParseUnitsOptions {
  locale?: AmountLocale;
  /** Upper bound for the parsed raw value. Defaults to uint256 max. */
  max?: bigint;
}

/**
 * Parse a human decimal string into base units.
 *
 * Strict rules (errors, never silent rounding):
 * - no exponents (`1e18`), no signs, no hex;
 * - at most one decimal separator for the locale;
 * - grouping separators only in the integer part and only in groups of three;
 * - more fractional digits than `decimals` is an error;
 * - result must fit uint256 (or `max`).
 *
 * The locale must be explicit: `1,000` means one thousand in `en` and one in `de`/`sv`.
 */
export function parseUnits(input: string, decimals: number, opts: ParseUnitsOptions = {}): bigint {
  assertDecimals(decimals);
  const locale = opts.locale ?? 'en';
  const max = opts.max ?? UINT256_MAX;
  const seps = LOCALE_SEPARATORS[locale];
  const s = input.trim();
  if (s.length === 0) throw new AmountError('empty', 'amount is empty');
  if (/[eE]/.test(s)) throw new AmountError('exponent_not_allowed', 'exponent notation is not allowed');
  if (s.startsWith('-')) throw new AmountError('negative_not_allowed', 'negative amounts are not allowed');
  if (s.startsWith('+')) throw new AmountError('invalid_character', 'sign characters are not allowed');

  const parts = s.split(seps.decimal);
  if (parts.length > 2) throw new AmountError('multiple_decimal_separators', 'more than one decimal separator');
  const intPartRaw = parts[0] ?? '';
  const fracPart = parts[1] ?? '';
  if (parts.length === 2 && fracPart.length === 0 && intPartRaw.length === 0) {
    throw new AmountError('empty', 'amount is empty');
  }

  // Integer part: digits plus optional grouping.
  let intDigits = intPartRaw;
  const usedGroup = seps.group.find((g) => intPartRaw.includes(g));
  if (usedGroup !== undefined) {
    // Mixing different grouping chars is rejected.
    for (const g of seps.group) {
      if (g !== usedGroup && intPartRaw.includes(g)) {
        throw new AmountError('misplaced_group_separator', 'mixed grouping separators');
      }
    }
    const groups = intPartRaw.split(usedGroup);
    const [head, ...rest] = groups;
    if (head === undefined || head.length === 0 || head.length > 3 || rest.some((g) => g.length !== 3)) {
      throw new AmountError('misplaced_group_separator', 'grouping separators must split the integer part into groups of three');
    }
    intDigits = groups.join('');
  }
  if (!/^\d*$/.test(intDigits)) throw new AmountError('invalid_character', 'invalid character in integer part');
  if (!/^\d*$/.test(fracPart)) {
    // A grouping char after the decimal separator, a second other-locale separator, letters, etc.
    throw new AmountError('invalid_character', 'invalid character in fractional part');
  }
  if (intDigits.length === 0 && fracPart.length === 0) throw new AmountError('empty', 'amount is empty');
  if (fracPart.length > decimals) {
    throw new AmountError('too_many_decimals', `at most ${decimals} decimal places are allowed`);
  }
  const raw = BigInt((intDigits.length ? intDigits : '0') + fracPart.padEnd(decimals, '0'));
  if (raw > max) throw new AmountError('overflow', 'amount exceeds the maximum representable value');
  return raw;
}

export interface FormatOptions {
  locale?: AmountLocale;
  /**
   * Show exactly this many fractional digits (pad with zeros, truncate toward zero).
   * Truncation never rounds up, so the displayed value is never more than the real one.
   */
  fixedDecimals?: number;
  /** Insert grouping separators in the integer part. Default true. */
  group?: boolean;
  /** Strip trailing zeros when fixedDecimals is not given. Default true. */
  trimTrailingZeros?: boolean;
}

export interface FormattedParts {
  integer: string;
  fraction: string;
  decimalSeparator: string;
  /** True when digits were dropped by `fixedDecimals`. UI should signal "approximately". */
  truncated: boolean;
  text: string;
}

function groupDigits(digits: string, sep: string): string {
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += sep;
    out += digits[i];
  }
  return out;
}

export function formatUnitsParts(raw: bigint, decimals: number, opts: FormatOptions = {}): FormattedParts {
  assertDecimals(decimals);
  if (raw < 0n) throw new AmountError('negative_not_allowed', 'cannot format a negative amount');
  const seps = LOCALE_SEPARATORS[opts.locale ?? 'en'];
  const s = raw.toString().padStart(decimals + 1, '0');
  const intDigits = s.slice(0, s.length - decimals);
  let frac = decimals > 0 ? s.slice(s.length - decimals) : '';
  let truncated = false;
  if (opts.fixedDecimals !== undefined) {
    if (!Number.isInteger(opts.fixedDecimals) || opts.fixedDecimals < 0) {
      throw new AmountError('invalid_decimals', 'fixedDecimals must be a non-negative integer');
    }
    if (frac.length > opts.fixedDecimals) {
      truncated = /[1-9]/.test(frac.slice(opts.fixedDecimals));
      frac = frac.slice(0, opts.fixedDecimals);
    } else {
      frac = frac.padEnd(opts.fixedDecimals, '0');
    }
  } else if (opts.trimTrailingZeros !== false) {
    frac = frac.replace(/0+$/, '');
  }
  const integer = opts.group === false ? intDigits : groupDigits(intDigits, seps.group[0] ?? '');
  const text = frac.length ? `${integer}${seps.decimal}${frac}` : integer;
  return { integer, fraction: frac, decimalSeparator: seps.decimal, truncated, text };
}

export function formatUnits(raw: bigint, decimals: number, opts: FormatOptions = {}): string {
  return formatUnitsParts(raw, decimals, opts).text;
}

export function formatAmount(a: Amount, opts: FormatOptions = {}): string {
  return `${formatUnits(a.raw, a.decimals, opts)} ${a.symbol}`;
}

export function makeAmount(raw: bigint, decimals: number, symbol: string, assetId: string): Amount {
  assertDecimals(decimals);
  if (raw < 0n) throw new AmountError('negative_not_allowed', 'amount cannot be negative');
  if (raw > UINT256_MAX) throw new AmountError('overflow', 'amount exceeds uint256');
  return Object.freeze({ raw, decimals, symbol, assetId });
}

export function parseAmount(
  input: string,
  asset: { decimals: number; symbol: string; assetId: string },
  opts: ParseUnitsOptions = {},
): Amount {
  return makeAmount(parseUnits(input, asset.decimals, opts), asset.decimals, asset.symbol, asset.assetId);
}

// ---- comparison and arithmetic (same asset only) ----

function assertSameAsset(a: Amount, b: Amount): void {
  if (a.assetId !== b.assetId || a.decimals !== b.decimals) {
    throw new AmountError('asset_mismatch', `cannot combine ${a.assetId} with ${b.assetId}`);
  }
}

/** -1, 0 or 1. Throws when assets differ: there are no implicit conversions. */
export function compareAmounts(a: Amount, b: Amount): -1 | 0 | 1 {
  assertSameAsset(a, b);
  return a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0;
}
export const eqAmount = (a: Amount, b: Amount): boolean => compareAmounts(a, b) === 0;
export const ltAmount = (a: Amount, b: Amount): boolean => compareAmounts(a, b) < 0;
export const lteAmount = (a: Amount, b: Amount): boolean => compareAmounts(a, b) <= 0;
export const gtAmount = (a: Amount, b: Amount): boolean => compareAmounts(a, b) > 0;
export const gteAmount = (a: Amount, b: Amount): boolean => compareAmounts(a, b) >= 0;
export const isZero = (a: Amount): boolean => a.raw === 0n;

export function addAmounts(a: Amount, b: Amount): Amount {
  assertSameAsset(a, b);
  return makeAmount(a.raw + b.raw, a.decimals, a.symbol, a.assetId);
}

/** Throws on underflow instead of clamping. Use `saturatingSub` if clamping is intended. */
export function subAmounts(a: Amount, b: Amount): Amount {
  assertSameAsset(a, b);
  if (b.raw > a.raw) throw new AmountError('underflow', 'result would be negative');
  return makeAmount(a.raw - b.raw, a.decimals, a.symbol, a.assetId);
}

export function saturatingSub(a: Amount, b: Amount): Amount {
  assertSameAsset(a, b);
  return makeAmount(a.raw > b.raw ? a.raw - b.raw : 0n, a.decimals, a.symbol, a.assetId);
}

export function minAmount(a: Amount, b: Amount): Amount {
  return lteAmount(a, b) ? a : b;
}
export function maxAmount(a: Amount, b: Amount): Amount {
  return gteAmount(a, b) ? a : b;
}

/** raw * bps / 10_000, floor. bps must be an integer in [0, 10_000]. */
export function applyBps(raw: bigint, bps: bigint): bigint {
  if (bps < 0n || bps > 10_000n) throw new AmountError('invalid_decimals', 'bps must be within [0, 10000]');
  return (raw * bps) / 10_000n;
}

export interface MaxSpendable {
  /** What the user can send. */
  spendable: bigint;
  /** Native units held back for gas. */
  reserve: bigint;
  /** True when the balance does not even cover the reserve. */
  insufficientForGas: boolean;
}

/**
 * "Max" button helper. For the native gas asset, keep `gasReserve` back
 * (typically gasLimit * maxFeePerGas with a safety margin, computed by the caller in bigint).
 * For non-native assets pass `isNativeGasAsset: false` – the full balance is spendable, and the
 * caller must separately check the native balance covers gas.
 */
export function maxWithGasReserve(
  balance: bigint,
  gasReserve: bigint,
  isNativeGasAsset: boolean,
): MaxSpendable {
  if (balance < 0n || gasReserve < 0n) throw new AmountError('negative_not_allowed', 'negative input');
  if (!isNativeGasAsset) return { spendable: balance, reserve: 0n, insufficientForGas: false };
  if (balance <= gasReserve) return { spendable: 0n, reserve: balance, insufficientForGas: balance < gasReserve };
  return { spendable: balance - gasReserve, reserve: gasReserve, insufficientForGas: false };
}

/** gasLimit * maxFeePerGas * (10_000 + marginBps) / 10_000, rounded up. */
export function gasReserveFor(gasLimit: bigint, maxFeePerGas: bigint, marginBps = 2_000n): bigint {
  const base = gasLimit * maxFeePerGas * (10_000n + marginBps);
  return (base + 9_999n) / 10_000n;
}

/** Convert between decimal scales. Downscaling must say how to handle the remainder. */
export function rescale(raw: bigint, fromDecimals: number, toDecimals: number, mode: 'exact' | 'floor' = 'exact'): bigint {
  assertDecimals(fromDecimals);
  assertDecimals(toDecimals);
  if (toDecimals >= fromDecimals) return raw * 10n ** BigInt(toDecimals - fromDecimals);
  const div = 10n ** BigInt(fromDecimals - toDecimals);
  if (mode === 'exact' && raw % div !== 0n) throw new AmountError('too_many_decimals', 'rescale would lose precision');
  return raw / div;
}

/** JSON-safe representation (bigint → decimal string). */
export interface AmountJSON {
  raw: string;
  decimals: number;
  symbol: string;
  assetId: string;
}
export function amountToJSON(a: Amount): AmountJSON {
  return { raw: a.raw.toString(10), decimals: a.decimals, symbol: a.symbol, assetId: a.assetId };
}
export function amountFromJSON(j: AmountJSON): Amount {
  if (!/^\d+$/.test(j.raw)) throw new AmountError('invalid_character', 'raw must be a decimal integer string');
  return makeAmount(BigInt(j.raw), j.decimals, j.symbol, j.assetId);
}
