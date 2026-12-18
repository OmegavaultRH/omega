/**
 * Pure readiness rules for the transaction review (no React). Authorize is enabled only when every required
 * field is present, the quote has not expired and there is no unacknowledged material change.
 */

export const REVIEW_FIELDS = [
  'origin',
  'account',
  'chain',
  'recipient',
  'amount',
  'balanceChange',
  'permissions',
  'feeProvider',
  'feeNetwork',
  'feeOmega',
  'slippage',
  'minReceived',
  'expiresAt',
  'signingMethod',
] as const;
export type ReviewField = (typeof REVIEW_FIELDS)[number];

export const REVIEW_FIELD_LABEL: Record<ReviewField, string> = {
  origin: 'Requested by',
  account: 'Account',
  chain: 'Network',
  recipient: 'Recipient',
  amount: 'Amount',
  balanceChange: 'Expected balance change',
  permissions: 'Permissions',
  feeProvider: 'Provider fee',
  feeNetwork: 'Network fee',
  feeOmega: 'Omega fee',
  slippage: 'Price can move by',
  minReceived: 'You get at least',
  expiresAt: 'Quote expires',
  signingMethod: 'Approved with',
};

/**
 * Field values. `undefined` = missing → blocks Authorize. Fields that do not apply must be passed explicitly as
 * the string 'Not applicable' (e.g. slippage on a plain send); empty arrays mean "none" and are allowed.
 */
export interface ReviewValues {
  origin?: string;
  account?: string;
  chain?: string;
  recipient?: string;
  amount?: string;
  balanceChange?: readonly { label: string; value: string }[];
  permissions?: readonly string[];
  feeProvider?: string;
  feeNetwork?: string;
  feeOmega?: string;
  slippage?: string;
  minReceived?: string;
  /** Epoch ms. */
  expiresAt?: number;
  signingMethod?: string;
}

export interface Readiness {
  ready: boolean;
  missing: ReviewField[];
  expired: boolean;
  secondsLeft: number | undefined;
  materialChange: boolean;
}

export function reviewReadiness(v: ReviewValues, nowMs: number, materialChange = false): Readiness {
  const missing = REVIEW_FIELDS.filter((f) => {
    const x = v[f];
    if (x === undefined || x === null) return true;
    if (typeof x === 'string') return x.trim().length === 0;
    if (typeof x === 'number') return !Number.isFinite(x);
    return false;
  });
  const secondsLeft = v.expiresAt === undefined ? undefined : Math.max(0, Math.floor((v.expiresAt - nowMs) / 1000));
  const expired = v.expiresAt !== undefined && nowMs >= v.expiresAt;
  return { ready: missing.length === 0 && !expired && !materialChange, missing, expired, secondsLeft, materialChange };
}

export function formatCountdown(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
