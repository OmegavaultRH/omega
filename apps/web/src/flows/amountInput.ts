/** Shared amount input logic (brief §08): locale, precision, gas reserve, max, invalid and overflow. */
import { AmountError, formatUnits, gasReserveFor, maxWithGasReserve, parseUnits, type AmountLocale } from '@omega/domain';

export type AmountInputError = AmountError['code'] | 'zero' | 'insufficient_balance' | 'insufficient_gas_reserve';

export type AmountCheck =
  | { ok: true; raw: bigint }
  | { ok: false; code: AmountInputError; message: string };

const MESSAGES: Record<AmountInputError, string> = {
  empty: 'Enter an amount.',
  invalid_character: 'Use digits and one decimal separator only.',
  exponent_not_allowed: 'Scientific notation is not accepted.',
  negative_not_allowed: 'Amounts cannot be negative.',
  multiple_decimal_separators: 'Use one decimal separator.',
  misplaced_group_separator: 'Group separators must split thousands.',
  too_many_decimals: 'Too many decimal places for this token.',
  overflow: 'Amount is too large.',
  invalid_decimals: 'This token reports invalid decimals.',
  asset_mismatch: 'Amounts of different assets cannot be combined.',
  underflow: 'Amount is too small.',
  zero: 'Enter an amount greater than zero.',
  insufficient_balance: 'More than your balance.',
  insufficient_gas_reserve: 'Leaves nothing for network fees.',
};

export function amountMessage(code: AmountInputError, decimals?: number): string {
  if (code === 'too_many_decimals' && decimals !== undefined) return `At most ${decimals} decimal places for this token.`;
  return MESSAGES[code];
}

export interface AmountCheckInput {
  text: string;
  decimals: number;
  locale?: AmountLocale;
  /** Known balance in base units; undefined = unknown (no balance check, UI says so). */
  balance?: bigint;
  /** Native asset: keep this much back for gas. */
  gasReserve?: bigint;
  isNative?: boolean;
}

export function checkAmount(i: AmountCheckInput): AmountCheck {
  let raw: bigint;
  try {
    raw = parseUnits(i.text, i.decimals, { locale: i.locale ?? 'en' });
  } catch (e) {
    if (e instanceof AmountError) return { ok: false, code: e.code, message: amountMessage(e.code, i.decimals) };
    throw e;
  }
  if (raw === 0n) return { ok: false, code: 'zero', message: amountMessage('zero') };
  if (i.balance !== undefined) {
    if (raw > i.balance) return { ok: false, code: 'insufficient_balance', message: amountMessage('insufficient_balance') };
    if (i.isNative && i.gasReserve !== undefined && raw > maxWithGasReserve(i.balance, i.gasReserve, true).spendable) {
      return { ok: false, code: 'insufficient_gas_reserve', message: amountMessage('insufficient_gas_reserve') };
    }
  }
  return { ok: true, raw };
}

/** Text for the Max button (exact, never rounded up). */
export function maxText(balance: bigint, decimals: number, gasReserve: bigint, isNative: boolean): string {
  const { spendable } = maxWithGasReserve(balance, gasReserve, isNative);
  return formatUnits(spendable, decimals, { group: false });
}

/** Native gas kept back by "Max": 500k gas at a 0.1 gwei cap + 20 % margin (Robinhood Chain fees are far lower). */
export const DEFAULT_GAS_RESERVE = gasReserveFor(500_000n, 100_000_000n);
