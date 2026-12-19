import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { AmountError, maxWithGasReserve, parseUnits, type AmountErrorCode, type AmountLocale } from '@omega/domain/amount';
import { formatFixed } from '../core/geometry.ts';
import { Field } from './Field.tsx';
import { cx } from './util.ts';

export const AMOUNT_ERROR_COPY: Record<AmountErrorCode | 'exceeds_balance' | 'insufficient_gas', string> = {
  empty: 'Enter an amount.',
  invalid_character: 'Use digits and one decimal separator only.',
  exponent_not_allowed: 'Exponent notation (like 1e18) is not allowed.',
  negative_not_allowed: 'Amounts cannot be negative.',
  multiple_decimal_separators: 'Use only one decimal separator.',
  misplaced_group_separator: 'Group digits in threes, or leave out the separators.',
  too_many_decimals: 'Too many decimal places for this asset.',
  overflow: 'This amount is too large.',
  invalid_decimals: 'This asset reports invalid decimals.',
  asset_mismatch: 'Amounts are in different assets.',
  underflow: 'This amount is too small.',
  exceeds_balance: 'More than your available balance.',
  insufficient_gas: 'Not enough left to pay network fees.',
};

export interface AmountParse {
  raw: bigint | null;
  error: keyof typeof AMOUNT_ERROR_COPY | null;
}

/** Strict parse via @omega/domain `parseUnits` plus balance checks. Pure. */
export function parseAmountInput(text: string, decimals: number, opts: { locale?: AmountLocale; balance?: bigint; gasReserve?: bigint; isNativeGasAsset?: boolean } = {}): AmountParse {
  if (text.trim() === '') return { raw: null, error: null };
  try {
    const raw = parseUnits(text, decimals, opts.locale ? { locale: opts.locale } : {});
    if (opts.balance !== undefined) {
      if (raw > opts.balance) return { raw, error: 'exceeds_balance' };
      if (opts.isNativeGasAsset && opts.gasReserve !== undefined && raw > opts.balance - opts.gasReserve) return { raw, error: 'insufficient_gas' };
    }
    return { raw, error: null };
  } catch (e) {
    if (e instanceof AmountError) return { raw: null, error: e.code };
    return { raw: null, error: 'invalid_character' };
  }
}

export interface AmountInputProps {
  label?: string;
  /** Show "Max keeps … for network fees" under the field (default true). */
  reserveHint?: boolean;
  value: string;
  onChange: (text: string, parsed: AmountParse) => void;
  decimals: number;
  symbol: string;
  locale?: AmountLocale;
  /** Available balance (base units). Enables Max and the balance check. Undefined = unknown balance. */
  balance?: bigint;
  /** Native units to keep for gas when this is the gas asset. */
  gasReserve?: bigint;
  isNativeGasAsset?: boolean;
  /** Fiat estimate, already formatted with its source ("≈ $1,520.00 · price 2 min old"). */
  fiat?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
  /** Optional picture shown before the symbol (a token logo). Display only. */
  symbolIcon?: ReactNode;
}

/**
 * Amount entry. Strict parsing (no exponents, no silent rounding, explicit locale). Max keeps the gas reserve
 * back for the native asset and says so. Errors are printed inline.
 */
export function AmountInput({ label = 'Amount', reserveHint = true, value, onChange, decimals, symbol, locale = 'en', balance, gasReserve = 0n, isNativeGasAsset = false, fiat, disabled, id, className, symbolIcon }: AmountInputProps) {
  const parsed = useMemo(
    () => parseAmountInput(value, decimals, { locale, ...(balance !== undefined ? { balance } : {}), gasReserve, isNativeGasAsset }),
    [value, decimals, locale, balance, gasReserve, isNativeGasAsset],
  );
  // The parent keeps the parse it got from onChange. When the balance (or decimals) arrives or changes AFTER the user
  // typed, the parse shown here changes but the parent's copy would stay stale: e.g. typed while the balance still read
  // 0, the field shows no error once the balance loads, yet the form still refuses "Enter a valid amount". Hand the new
  // parse to the parent whenever its outcome (raw amount or error) differs from the last one we reported. A value the
  // parent set itself (a deep link's amount, parsed there before the token's decimals or balance were known) has no
  // report yet, so it is handed back once too.
  const reported = useRef<AmountParse | null>(null);
  const emit = (text: string, p: AmountParse) => {
    reported.current = p;
    onChange(text, p);
  };
  useEffect(() => {
    const last = reported.current;
    if (!value) return;
    if (last === null || last.raw !== parsed.raw || last.error !== parsed.error) emit(value, parsed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed]);
  const max = balance !== undefined ? maxWithGasReserve(balance, gasReserve, isNativeGasAsset) : undefined;
  const sep = locale === 'en' ? '.' : ',';
  const fmt = (raw: bigint) => {
    const t = formatFixed(raw, decimals, decimals).text.replace(/,/g, '');
    const trimmed = t.includes('.') ? t.replace(/0+$/, '').replace(/\.$/, '') : t;
    return sep === ',' ? trimmed.replace('.', ',') : trimmed;
  };
  const setMax = () => {
    if (!max) return;
    const text = fmt(max.spendable);
    emit(text, parseAmountInput(text, decimals, { locale, balance: balance!, gasReserve, isNativeGasAsset }));
  };
  // Only a known balance is shown: while it is unknown the corner stays empty.
  const balText = balance === undefined ? undefined : `Balance ${formatFixed(balance, decimals, Math.min(decimals, 6)).text} ${symbol}`;
  const hint = reserveHint && max && isNativeGasAsset && max.reserve > 0n ? `Max keeps ${fmt(max.reserve)} ${symbol} for network fees.` : undefined;
  return (
    <Field label={label} aside={balText} error={parsed.error ? AMOUNT_ERROR_COPY[parsed.error] : undefined} hint={hint} {...(id ? { id } : {})} className={cx('om-amount', className)}>
      {(ctl) => (
        <div className="om-amount__box">
          <input
            {...ctl}
            className={`om-amount__input${value.length > 20 ? ' is-xlong' : value.length > 13 ? ' is-long' : ''}`}
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder={`0${sep}00`}
            value={value}
            disabled={disabled}
            onChange={(e) => emit(e.target.value, parseAmountInput(e.target.value, decimals, { locale, ...(balance !== undefined ? { balance } : {}), gasReserve, isNativeGasAsset }))}
          />
          <span className={cx('om-amount__sym', symbolIcon ? 'has-icon' : undefined)}>{symbolIcon}{symbol}</span>
          <button type="button" className="om-amount__max" onClick={setMax} disabled={disabled || !max || max.spendable === 0n}>
            Max
          </button>
          {fiat ? <span className="om-amount__fiat">{fiat}</span> : null}
        </div>
      )}
    </Field>
  );
}
