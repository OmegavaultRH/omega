import { describe, expect, it } from 'vitest';
import { checkAmount, maxText } from './amountInput.ts';

describe('amount input', () => {
  it('parses exact base units per locale and rejects floats tricks', () => {
    expect(checkAmount({ text: '1.5', decimals: 18 })).toEqual({ ok: true, raw: 1_500_000_000_000_000_000n });
    expect(checkAmount({ text: '1,5', decimals: 6, locale: 'de' })).toEqual({ ok: true, raw: 1_500_000n });
    expect(checkAmount({ text: '1e3', decimals: 6 })).toMatchObject({ ok: false, code: 'exponent_not_allowed' });
    expect(checkAmount({ text: '0.0000001', decimals: 6 })).toMatchObject({ ok: false, code: 'too_many_decimals', message: 'At most 6 decimal places for this token.' });
    expect(checkAmount({ text: '0', decimals: 6 })).toMatchObject({ ok: false, code: 'zero' });
    expect(checkAmount({ text: '', decimals: 6 })).toMatchObject({ ok: false, code: 'empty' });
    expect(checkAmount({ text: '9'.repeat(90), decimals: 0 })).toMatchObject({ ok: false, code: 'overflow' });
    expect(checkAmount({ text: '-1', decimals: 6 })).toMatchObject({ ok: false, code: 'negative_not_allowed' });
  });

  it('checks balance and keeps a gas reserve for the native asset', () => {
    expect(checkAmount({ text: '2', decimals: 0, balance: 1n })).toMatchObject({ ok: false, code: 'insufficient_balance' });
    expect(checkAmount({ text: '10', decimals: 0, balance: 10n, gasReserve: 1n, isNative: true })).toMatchObject({ ok: false, code: 'insufficient_gas_reserve' });
    expect(checkAmount({ text: '9', decimals: 0, balance: 10n, gasReserve: 1n, isNative: true })).toEqual({ ok: true, raw: 9n });
  });

  it('max never rounds up and holds back gas for ETH', () => {
    expect(maxText(1_000_000_000_000_000_000n, 18, 10_000_000_000_000n, true)).toBe('0.99999');
    expect(maxText(123_456_789n, 6, 10n, false)).toBe('123.456789');
  });
});
