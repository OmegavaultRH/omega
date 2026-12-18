import { describe, expect, it } from 'vitest';
import {
  AmountError,
  UINT256_MAX,
  addAmounts,
  amountFromJSON,
  amountToJSON,
  compareAmounts,
  formatUnits,
  formatUnitsParts,
  gasReserveFor,
  makeAmount,
  maxWithGasReserve,
  parseAmount,
  parseUnits,
  rescale,
  subAmounts,
} from './amount.ts';

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as AmountError).code;
  }
  return 'no-error';
};

describe('parseUnits', () => {
  it('parses en, de and sv formats', () => {
    expect(parseUnits('1,234.5', 18)).toBe(1_234_500_000_000_000_000_000n);
    expect(parseUnits('1.234,5', 6, { locale: 'de' })).toBe(1_234_500_000n);
    expect(parseUnits('1 234,5', 6, { locale: 'sv' })).toBe(1_234_500_000n);
    expect(parseUnits('1 234,5', 6, { locale: 'sv' })).toBe(1_234_500_000n);
    expect(parseUnits('1 234 567,000001', 6, { locale: 'sv' })).toBe(1_234_567_000_001n);
    expect(parseUnits('  0.5 ', 1)).toBe(5n);
    expect(parseUnits('.5', 1)).toBe(5n);
    expect(parseUnits('5.', 1)).toBe(50n);
    expect(parseUnits('007', 0)).toBe(7n);
  });
  it('same string means different things per locale', () => {
    expect(parseUnits('1,000', 3, { locale: 'en' })).toBe(1_000_000n);
    expect(parseUnits('1,000', 3, { locale: 'de' })).toBe(1_000n);
  });
  it('rejects exponents, signs, garbage', () => {
    expect(code(() => parseUnits('1e18', 18))).toBe('exponent_not_allowed');
    expect(code(() => parseUnits('1E3', 18))).toBe('exponent_not_allowed');
    expect(code(() => parseUnits('-1', 18))).toBe('negative_not_allowed');
    expect(code(() => parseUnits('+1', 18))).toBe('invalid_character');
    expect(code(() => parseUnits('0x10', 18))).toBe('invalid_character');
    expect(code(() => parseUnits('', 18))).toBe('empty');
    expect(code(() => parseUnits('.', 18))).toBe('empty');
    expect(code(() => parseUnits('1.2.3', 18))).toBe('multiple_decimal_separators');
    expect(code(() => parseUnits('1,2,3', 18, { locale: 'de' }))).toBe('multiple_decimal_separators');
    expect(code(() => parseUnits('NaN', 18))).toBe('invalid_character');
    expect(code(() => parseUnits('Infinity', 18))).toBe('invalid_character');
    expect(code(() => parseUnits('١٢', 18))).toBe('invalid_character');
  });
  it('rejects misplaced grouping', () => {
    expect(code(() => parseUnits('1,23.4', 18))).toBe('misplaced_group_separator');
    expect(code(() => parseUnits(',123', 18))).toBe('misplaced_group_separator');
    expect(code(() => parseUnits('1234,567', 18))).toBe('misplaced_group_separator');
    expect(code(() => parseUnits('1.5,5', 18))).toBe('invalid_character');
    expect(code(() => parseUnits('1 234 567', 6, { locale: 'sv' }))).toBe('misplaced_group_separator');
    expect(code(() => parseUnits('1.000,5', 6, { locale: 'en' }))).toBe('invalid_character');
  });
  it('errors on too many decimals instead of rounding', () => {
    expect(code(() => parseUnits('0.1234567', 6))).toBe('too_many_decimals');
    expect(code(() => parseUnits('1.0', 0))).toBe('too_many_decimals');
    expect(parseUnits('0.123456', 6)).toBe(123_456n);
  });
  it('detects overflow vs uint256 and custom max', () => {
    expect(parseUnits(UINT256_MAX.toString(), 0)).toBe(UINT256_MAX);
    expect(code(() => parseUnits((UINT256_MAX + 1n).toString(), 0))).toBe('overflow');
    expect(code(() => parseUnits('1' + '0'.repeat(60), 18))).toBe('overflow');
    expect(code(() => parseUnits('11', 0, { max: 10n }))).toBe('overflow');
  });
  it('rejects invalid decimals', () => {
    expect(code(() => parseUnits('1', -1))).toBe('invalid_decimals');
    expect(code(() => parseUnits('1', 1.5))).toBe('invalid_decimals');
    expect(code(() => parseUnits('1', 256))).toBe('invalid_decimals');
  });
});

describe('formatUnits', () => {
  it('formats with grouping and trimming', () => {
    expect(formatUnits(1_234_500_000_000_000_000_000n, 18)).toBe('1,234.5');
    expect(formatUnits(1_234_500_000n, 6, { locale: 'de' })).toBe('1.234,5');
    expect(formatUnits(1_234_500_000n, 6, { locale: 'sv' })).toBe('1 234,5');
    expect(formatUnits(0n, 18)).toBe('0');
    expect(formatUnits(1n, 18)).toBe('0.000000000000000001');
    expect(formatUnits(1_000_000n, 0, { group: false })).toBe('1000000');
  });
  it('fixed decimals pad and truncate (never round up)', () => {
    expect(formatUnits(1_500_000n, 6, { fixedDecimals: 2 })).toBe('1.50');
    const p = formatUnitsParts(1_999_999n, 6, { fixedDecimals: 2 });
    expect(p.text).toBe('1.99');
    expect(p.truncated).toBe(true);
    expect(formatUnitsParts(1_990_000n, 6, { fixedDecimals: 2 }).truncated).toBe(false);
    expect(formatUnits(5n, 0, { fixedDecimals: 3 })).toBe('5.000');
  });
  it('round-trips parse(format(x)) for random values', () => {
    for (let i = 0; i < 500; i++) {
      const decimals = i % 30;
      const bytes = new Uint8Array(1 + (i % 32));
      crypto.getRandomValues(bytes);
      const raw = BigInt('0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''));
      for (const locale of ['en', 'de', 'sv'] as const) {
        expect(parseUnits(formatUnits(raw, decimals, { locale }), decimals, { locale })).toBe(raw);
      }
    }
  });
});

describe('Amount helpers', () => {
  const eth = { decimals: 18, symbol: 'ETH', assetId: '4663:native' };
  const usdc = { decimals: 6, symbol: 'USDC', assetId: '4663:0x0000000000000000000000000000000000000001' };
  it('compares and adds only same asset', () => {
    const a = parseAmount('1', eth);
    const b = parseAmount('2', eth);
    expect(compareAmounts(a, b)).toBe(-1);
    expect(addAmounts(a, b).raw).toBe(3n * 10n ** 18n);
    expect(code(() => compareAmounts(a, parseAmount('1', usdc)))).toBe('asset_mismatch');
    expect(code(() => subAmounts(a, b))).toBe('underflow');
  });
  it('JSON round trip', () => {
    const a = makeAmount(123n, 6, 'USDC', usdc.assetId);
    expect(amountFromJSON(amountToJSON(a))).toEqual(a);
    expect(code(() => amountFromJSON({ ...amountToJSON(a), raw: '1.5' }))).toBe('invalid_character');
  });
  it('max with gas reserve', () => {
    expect(maxWithGasReserve(100n, 30n, true)).toEqual({ spendable: 70n, reserve: 30n, insufficientForGas: false });
    expect(maxWithGasReserve(30n, 30n, true)).toEqual({ spendable: 0n, reserve: 30n, insufficientForGas: false });
    expect(maxWithGasReserve(10n, 30n, true)).toEqual({ spendable: 0n, reserve: 10n, insufficientForGas: true });
    expect(maxWithGasReserve(10n, 30n, false)).toEqual({ spendable: 10n, reserve: 0n, insufficientForGas: false });
    expect(gasReserveFor(21_000n, 20_000_000n)).toBe(504_000_000_000n);
    expect(gasReserveFor(1n, 1n, 1n)).toBe(2n); // rounds up
  });
  it('rescale', () => {
    expect(rescale(1n, 6, 18)).toBe(10n ** 12n);
    expect(rescale(10n ** 12n, 18, 6)).toBe(1n);
    expect(code(() => rescale(10n ** 12n + 1n, 18, 6))).toBe('too_many_decimals');
    expect(rescale(10n ** 12n + 1n, 18, 6, 'floor')).toBe(1n);
  });
});
