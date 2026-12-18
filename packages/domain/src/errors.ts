/**
 * Error taxonomy shared by every surface (brief §08 shared design acceptance).
 * Each code maps to user-facing copy keys and safe recovery actions. `retry` states whether an automatic retry
 * is ever allowed: only idempotent reads may be retried automatically; money-moving steps never are.
 */
import type { MessageKey } from './i18n.ts';

export const ERROR_CODES = [
  'disconnected',
  'unsupported_network',
  'slow_rpc',
  'expired_quote',
  'insufficient_gas',
  'user_rejected',
  'stale_price',
  'device_revoked',
  'locked_keys',
  'recovery_unavailable',
  'interrupted',
  'unknown',
] as const;
export type OmegaErrorCode = (typeof ERROR_CODES)[number];

export type RecoveryActionId =
  | 'connect'
  | 'switchNetwork'
  | 'retryRead'
  | 'useOtherRpc'
  | 'requote'
  | 'reduceAmount'
  | 'addGasFunds'
  | 'reviewAgain'
  | 'dismiss'
  | 'continueWithoutFiat'
  | 'useOtherDevice'
  | 'startRecovery'
  | 'unlock'
  | 'setUpRecovery'
  | 'checkStatus'
  | 'openExplorer';

export interface ErrorSpec {
  code: OmegaErrorCode;
  severity: 'info' | 'warning' | 'blocking';
  titleKey: MessageKey;
  bodyKey: MessageKey;
  actions: readonly RecoveryActionId[];
  /** `read_only_auto`: may auto-retry reads with backoff. `never_auto`: only an explicit user action. */
  retry: 'read_only_auto' | 'never_auto';
}

export const ERROR_SPECS: Readonly<Record<OmegaErrorCode, ErrorSpec>> = {
  disconnected: { code: 'disconnected', severity: 'blocking', titleKey: 'error.disconnected.title', bodyKey: 'error.disconnected.body', actions: ['connect'], retry: 'never_auto' },
  unsupported_network: { code: 'unsupported_network', severity: 'blocking', titleKey: 'error.unsupportedNetwork.title', bodyKey: 'error.unsupportedNetwork.body', actions: ['switchNetwork', 'dismiss'], retry: 'never_auto' },
  slow_rpc: { code: 'slow_rpc', severity: 'warning', titleKey: 'error.slowRpc.title', bodyKey: 'error.slowRpc.body', actions: ['retryRead', 'useOtherRpc'], retry: 'read_only_auto' },
  expired_quote: { code: 'expired_quote', severity: 'blocking', titleKey: 'error.expiredQuote.title', bodyKey: 'error.expiredQuote.body', actions: ['requote'], retry: 'never_auto' },
  insufficient_gas: { code: 'insufficient_gas', severity: 'blocking', titleKey: 'error.insufficientGas.title', bodyKey: 'error.insufficientGas.body', actions: ['reduceAmount', 'addGasFunds'], retry: 'never_auto' },
  user_rejected: { code: 'user_rejected', severity: 'info', titleKey: 'error.userRejected.title', bodyKey: 'error.userRejected.body', actions: ['reviewAgain', 'dismiss'], retry: 'never_auto' },
  stale_price: { code: 'stale_price', severity: 'warning', titleKey: 'error.stalePrice.title', bodyKey: 'error.stalePrice.body', actions: ['retryRead'], retry: 'read_only_auto' },
  device_revoked: { code: 'device_revoked', severity: 'blocking', titleKey: 'error.deviceRevoked.title', bodyKey: 'error.deviceRevoked.body', actions: ['useOtherDevice', 'startRecovery'], retry: 'never_auto' },
  locked_keys: { code: 'locked_keys', severity: 'blocking', titleKey: 'error.lockedKeys.title', bodyKey: 'error.lockedKeys.body', actions: ['unlock'], retry: 'never_auto' },
  recovery_unavailable: { code: 'recovery_unavailable', severity: 'blocking', titleKey: 'error.recoveryUnavailable.title', bodyKey: 'error.recoveryUnavailable.body', actions: ['setUpRecovery', 'useOtherDevice'], retry: 'never_auto' },
  interrupted: { code: 'interrupted', severity: 'warning', titleKey: 'error.interrupted.title', bodyKey: 'error.interrupted.body', actions: ['checkStatus', 'openExplorer'], retry: 'never_auto' },
  unknown: { code: 'unknown', severity: 'blocking', titleKey: 'error.unknown.title', bodyKey: 'error.unknown.body', actions: ['checkStatus', 'dismiss'], retry: 'never_auto' },
};

export class OmegaError extends Error {
  readonly code: OmegaErrorCode;
  readonly params: Readonly<Record<string, string>>;
  constructor(code: OmegaErrorCode, message?: string, params: Record<string, string> = {}, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'OmegaError';
    this.code = code;
    this.params = params;
  }
  get spec(): ErrorSpec {
    return ERROR_SPECS[this.code];
  }
}

/** Map common wallet/RPC errors (EIP-1193 codes, viem names) onto the taxonomy. */
export function classifyError(err: unknown): OmegaErrorCode {
  if (err instanceof OmegaError) return err.code;
  const e = err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null;
  const code = typeof e?.code === 'number' ? e.code : undefined;
  const name = typeof e?.name === 'string' ? e.name : '';
  const msg = typeof e?.message === 'string' ? e.message.toLowerCase() : '';
  if (code === 4001 || name === 'UserRejectedRequestError' || msg.includes('user rejected') || msg.includes('user denied')) return 'user_rejected';
  if (code === 4900 || code === 4100 || name === 'ProviderDisconnectedError' || name === 'ChainDisconnectedError') return 'disconnected';
  if (code === 4902 || name === 'ChainNotConfiguredError' || name === 'ChainMismatchError') return 'unsupported_network';
  if (name === 'TimeoutError' || name === 'HttpRequestError' || msg.includes('timeout') || msg.includes('timed out')) return 'slow_rpc';
  if (msg.includes('insufficient funds') || name === 'InsufficientFundsError') return 'insufficient_gas';
  if (e?.cause !== undefined && e.cause !== err) {
    const inner = classifyError(e.cause);
    if (inner !== 'unknown') return inner;
  }
  return 'unknown';
}
