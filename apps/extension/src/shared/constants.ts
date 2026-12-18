export const MESSAGE_VERSION = 1 as const;
/** Hard cap on serialized message size (bytes of JSON). Larger messages are dropped before parsing. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Calldata cap for dApp review requests (hex chars incl. 0x). 48 KiB of calldata. */
export const MAX_CALLDATA_HEX = 2 + 48 * 1024 * 2;
/** Request-id ledger retention. */
export const REQUEST_LEDGER_TTL_MS = 30 * 60_000;
/** Vault session defaults (docs/key-lifecycle.md §4): 5 min idle, 30 min absolute; configurable shorter only. */
export const IDLE_LOCK_MS_DEFAULT = 5 * 60_000;
export const ABSOLUTE_LOCK_MS_MAX = 30 * 60_000;
export const IDLE_LOCK_CHOICES_MIN = [1, 2, 5] as const;
export const HANDOFF_TTL_MS = 15 * 60_000;
/**
 * How long after a handoff token expires its hash report is still accepted. Applies only to a token whose tab fetched
 * the transaction (a wallet prompt can exist only after that fetch), so a slow wallet still lands its hash while a
 * leaked, never-fetched or long-dead token cannot mark the job submitted.
 */
export const HANDOFF_REPORT_GRACE_MS = 10 * 60_000;
export const ALARM_AUTOLOCK = 'omega.autolock';
export const ALARM_POLL = 'omega.poll';
export const ALARM_PRUNE = 'omega.prune';
export const WIPE_CONFIRM_TEXT = 'ERASE THIS DEVICE KEY';
export const REVIEW_PROVIDER_NAME = 'Omega (review only)';
export const REVIEW_PROVIDER_RDNS = 'local.omega.review-only';
/** Built-in wallet (src/shared/wallet.ts, src/background/wallet.ts). */
export const ALARM_WALLET_LOCK = 'omega.wallet.autolock';
export const WALLET_REMOVE_TEXT = 'REMOVE WALLET';
export const WALLET_PROVIDER_NAME = 'Omega';
export const WALLET_PROVIDER_RDNS = 'tech.omegavault.wallet';
/** A dApp request waits this long for a decision in the approval window, then fails closed (4001 to the page). */
export const WALLET_REQUEST_TTL_MS = 10 * 60_000;
/** Finished requests stay readable (by the same origin + tab) this long so the page can collect the result. */
export const WALLET_RESULT_TTL_MS = 5 * 60_000;
/** Chains the wallet signs for. 31337 (local anvil) is added only in dev builds with a configured RPC. */
export const WALLET_SIGN_CHAINS = [4663, 46630, 1] as const;
