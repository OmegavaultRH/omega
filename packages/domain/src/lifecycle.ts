/**
 * Transaction lifecycle (brief §08, §13.1, §13.3).
 *
 *   draft → validating → quoted | simulated → review → authorizing → submitted → confirming
 *         → finalized | failed | replaced | dropped | rejected
 *
 * Bridges add explicit source/destination phases after `authorizing`:
 *   source_submitted → source_finalized → relaying → destination_submitted → destination_finalized
 *   with refunded | claim_required | unknown | failed as alternative outcomes.
 *
 * Invariants enforced by the pure reducer:
 * - `authorize` only from `review`, only when the reviewed digest equals the current material digest and the
 *   quote (if any) has not expired.
 * - Any material change before submission invalidates review: the job returns to `validating` and must be
 *   re-quoted/re-simulated and re-reviewed.
 * - Nothing transitions from a terminal state. There is no automatic retry: `prepareUserRetry` creates a new
 *   draft job (new idempotency key) that must go through review again, and it requires an explicit user action.
 * - Jobs contain only non-sensitive fields (no keys, signatures, seeds, notes) and serialize to JSON.
 */
import { z } from 'zod';

export const SINGLE_CHAIN_STATES = [
  'draft',
  'validating',
  'quoted',
  'simulated',
  'review',
  'authorizing',
  'submitted',
  'confirming',
  'finalized',
  'failed',
  'replaced',
  'dropped',
  'rejected',
] as const;

export const BRIDGE_STATES = [
  'source_submitted',
  'source_finalized',
  'relaying',
  'destination_submitted',
  'destination_finalized',
  'refunded',
  'claim_required',
  'unknown',
] as const;

export const TX_STATES = [...SINGLE_CHAIN_STATES, ...BRIDGE_STATES] as const;
export type TxState = (typeof TX_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<TxState> = new Set<TxState>([
  'finalized',
  'failed',
  'replaced',
  'dropped',
  'rejected',
  'destination_finalized',
  'refunded',
]);

/** States after which funds may have moved; the job can no longer be edited or abandoned silently. */
export const POST_SUBMISSION_STATES: ReadonlySet<TxState> = new Set<TxState>([
  'submitted',
  'confirming',
  'finalized',
  'failed',
  'replaced',
  'dropped',
  'source_submitted',
  'source_finalized',
  'relaying',
  'destination_submitted',
  'destination_finalized',
  'refunded',
  'claim_required',
  'unknown',
]);

export const JOB_KINDS = [
  'transfer',
  'approve',
  'revoke',
  'swap',
  'bridge',
  /** Canonical bridge: Outbox.executeTransaction on the parent chain (single-chain job). */
  'bridge_claim',
  /** Canonical bridge: ArbRetryableTx.redeem on the child chain (single-chain job). */
  'bridge_redeem',
  'vault_deposit',
  'vault_withdraw',
  'vault_action',
  'privacy_deposit',
  'privacy_transfer',
  'privacy_withdraw',
  'liquidity_add',
  'liquidity_remove',
  'hoodlock_lock',
  'hoodlock_withdraw',
  'hoodlock_extend',
  'reward_claim',
  /** Omega agent wallet, owner side: create, deposit, withdraw, caps, agents, recipients, pause (apps/web /agents). */
  'agent_wallet',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

const decimalString = z.string().regex(/^\d+$/, 'decimal integer string');
const hexString = z.string().regex(/^0x[0-9a-fA-F]*$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

/** Fields that, when changed, require a fresh quote/simulation and re-review. All non-sensitive. */
export const MaterialSchema = z
  .object({
    chainId: z.number().int().positive(),
    destinationChainId: z.number().int().positive().optional(),
    from: address,
    to: address,
    assetId: z.string().min(1),
    amountRaw: decimalString,
    valueRaw: decimalString.optional(),
    calldataHash: hexString.optional(),
    recipient: address.optional(),
    maxFeeRaw: decimalString.optional(),
    slippageBps: z.number().int().min(0).max(10_000).optional(),
    providerId: z.string().optional(),
  })
  .strict();
export type Material = z.infer<typeof MaterialSchema>;

export const JobQuoteRefSchema = z
  .object({
    quoteId: z.string().min(1),
    expiresAt: z.number().int(),
    providerId: z.string().optional(),
  })
  .strict();

export const JobErrorSchema = z
  .object({ code: z.string(), message: z.string().max(500), at: z.number().int() })
  .strict();

export const HistoryEntrySchema = z
  .object({ from: z.enum(TX_STATES), to: z.enum(TX_STATES), event: z.string(), at: z.number().int() })
  .strict();

export const JobSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    idempotencyKey: z.string().min(16),
    kind: z.enum(JOB_KINDS),
    flow: z.enum(['single', 'bridge']),
    state: z.enum(TX_STATES),
    material: MaterialSchema,
    /** Digest of `material` the user reviewed. Undefined means review is required. */
    reviewedDigest: z.string().optional(),
    quote: JobQuoteRefSchema.optional(),
    simulatedAtBlock: decimalString.optional(),
    txHash: txHash.optional(),
    replacedBy: txHash.optional(),
    sourceTxHash: txHash.optional(),
    destinationTxHash: txHash.optional(),
    confirmedBlock: decimalString.optional(),
    error: JobErrorSchema.optional(),
    retryOf: z.string().optional(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    history: z.array(HistoryEntrySchema).max(200),
  })
  .strict();
export type Job = z.infer<typeof JobSchema>;

export type TxEvent =
  | { type: 'START_VALIDATION' }
  | { type: 'QUOTE_RECEIVED'; quoteId: string; expiresAt: number; providerId?: string }
  | { type: 'SIMULATED'; block: bigint }
  | { type: 'VALIDATION_FAILED'; code: string; message: string }
  | { type: 'OPEN_REVIEW' }
  | { type: 'MATERIAL_CHANGED'; material: Material }
  | { type: 'TICK' }
  | { type: 'USER_CONFIRMED'; reviewedDigest: string }
  | { type: 'USER_REJECTED' }
  | { type: 'SUBMITTED'; txHash: `0x${string}` }
  | { type: 'INCLUDED'; block: bigint }
  | { type: 'FINALIZED'; block: bigint }
  | { type: 'REVERTED'; message: string }
  | { type: 'REPLACED'; by: `0x${string}` }
  | { type: 'DROPPED' }
  | { type: 'CANCEL' }
  // bridge
  | { type: 'SOURCE_SUBMITTED'; txHash: `0x${string}` }
  | { type: 'SOURCE_FINALIZED'; block: bigint }
  | { type: 'RELAYING' }
  | { type: 'DESTINATION_SUBMITTED'; txHash: `0x${string}` }
  | { type: 'DESTINATION_FINALIZED'; block: bigint }
  | { type: 'REFUNDED'; txHash?: `0x${string}` }
  | { type: 'CLAIM_REQUIRED' }
  | { type: 'STATUS_UNKNOWN'; message: string };

export type TransitionResult =
  | { ok: true; job: Job }
  | { ok: false; code: 'invalid_transition' | 'terminal' | 'review_required' | 'quote_expired' | 'digest_mismatch' | 'post_submission_change'; message: string; job: Job };

/** Allowed (state → event types). Guards are additionally checked in the reducer. */
export const ALLOWED: Readonly<Record<TxState, readonly TxEvent['type'][]>> = {
  draft: ['START_VALIDATION', 'MATERIAL_CHANGED', 'CANCEL'],
  validating: ['QUOTE_RECEIVED', 'SIMULATED', 'VALIDATION_FAILED', 'MATERIAL_CHANGED', 'CANCEL'],
  quoted: ['SIMULATED', 'OPEN_REVIEW', 'MATERIAL_CHANGED', 'TICK', 'CANCEL'],
  simulated: ['QUOTE_RECEIVED', 'OPEN_REVIEW', 'MATERIAL_CHANGED', 'TICK', 'CANCEL'],
  review: ['USER_CONFIRMED', 'USER_REJECTED', 'MATERIAL_CHANGED', 'TICK', 'CANCEL'],
  authorizing: ['SUBMITTED', 'SOURCE_SUBMITTED', 'USER_REJECTED', 'MATERIAL_CHANGED', 'VALIDATION_FAILED'],
  submitted: ['INCLUDED', 'REVERTED', 'REPLACED', 'DROPPED'],
  confirming: ['FINALIZED', 'REVERTED', 'REPLACED', 'DROPPED'],
  finalized: [],
  failed: [],
  replaced: [],
  dropped: [],
  rejected: [],
  source_submitted: ['SOURCE_FINALIZED', 'REVERTED', 'REPLACED', 'DROPPED', 'STATUS_UNKNOWN'],
  source_finalized: ['RELAYING', 'DESTINATION_SUBMITTED', 'REFUNDED', 'CLAIM_REQUIRED', 'STATUS_UNKNOWN'],
  relaying: ['DESTINATION_SUBMITTED', 'REFUNDED', 'CLAIM_REQUIRED', 'STATUS_UNKNOWN', 'REVERTED'],
  destination_submitted: ['DESTINATION_FINALIZED', 'REVERTED', 'CLAIM_REQUIRED', 'STATUS_UNKNOWN'],
  destination_finalized: [],
  refunded: [],
  claim_required: ['DESTINATION_SUBMITTED', 'STATUS_UNKNOWN'],
  // `unknown` is not terminal: a later verified provider/chain observation may resolve it.
  unknown: ['SOURCE_FINALIZED', 'RELAYING', 'DESTINATION_SUBMITTED', 'DESTINATION_FINALIZED', 'REFUNDED', 'CLAIM_REQUIRED'],
};

/**
 * Deterministic digest of the material fields (sorted-key canonical JSON, FNV-1a 64 + length).
 * This is a change detector for UI state, not a security commitment; signing binds the real payload.
 */
export function materialDigest(m: Material): string {
  const keys = Object.keys(m).sort() as (keyof Material)[];
  const canon = JSON.stringify(keys.filter((k) => m[k] !== undefined).map((k) => [k, m[k]]));
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (let i = 0; i < canon.length; i++) {
    h ^= BigInt(canon.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return `m1:${canon.length.toString(16)}:${h.toString(16).padStart(16, '0')}`;
}

export interface NewJobInput {
  id: string;
  idempotencyKey: string;
  kind: JobKind;
  material: Material;
  now: number;
  retryOf?: string;
}

export function createJob(input: NewJobInput): Job {
  const job: Job = {
    schemaVersion: 1,
    id: input.id,
    idempotencyKey: input.idempotencyKey,
    kind: input.kind,
    flow: input.kind === 'bridge' || input.material.destinationChainId !== undefined ? 'bridge' : 'single',
    state: 'draft',
    material: MaterialSchema.parse(input.material),
    createdAt: input.now,
    updatedAt: input.now,
    history: [],
    ...(input.retryOf ? { retryOf: input.retryOf } : {}),
  };
  return JobSchema.parse(job);
}

function move(job: Job, to: TxState, event: string, now: number, patch: Partial<Job> = {}): Job {
  const history = [...job.history, { from: job.state, to, event, at: now }].slice(-200);
  return { ...job, ...patch, state: to, updatedAt: now, history };
}

function fail(job: Job, code: Extract<TransitionResult, { ok: false }>['code'], message: string): TransitionResult {
  return { ok: false, code, message, job };
}

export function isQuoteExpired(job: Job, now: number): boolean {
  return job.quote !== undefined && now >= job.quote.expiresAt;
}

/**
 * Pure reducer. `now` is epoch milliseconds supplied by the caller (no hidden clock).
 */
export function transition(job: Job, event: TxEvent, now: number): TransitionResult {
  if (TERMINAL_STATES.has(job.state)) return fail(job, 'terminal', `job is in terminal state ${job.state}`);
  const allowed = ALLOWED[job.state];
  if (!allowed.includes(event.type)) {
    if (event.type === 'MATERIAL_CHANGED' && POST_SUBMISSION_STATES.has(job.state)) {
      return fail(job, 'post_submission_change', 'cannot change a transaction after submission');
    }
    return fail(job, 'invalid_transition', `${event.type} not allowed in ${job.state}`);
  }

  // Bridge-only / single-only events.
  if (job.flow === 'single' && event.type === 'SOURCE_SUBMITTED') return fail(job, 'invalid_transition', 'not a bridge job');
  if (job.flow === 'bridge' && event.type === 'SUBMITTED') return fail(job, 'invalid_transition', 'bridge jobs use SOURCE_SUBMITTED');

  switch (event.type) {
    case 'START_VALIDATION':
      return { ok: true, job: move(job, 'validating', event.type, now) };
    case 'QUOTE_RECEIVED': {
      if (now >= event.expiresAt) return fail(job, 'quote_expired', 'quote already expired');
      const quote = { quoteId: event.quoteId, expiresAt: event.expiresAt, ...(event.providerId ? { providerId: event.providerId } : {}) };
      return { ok: true, job: move(job, 'quoted', event.type, now, { quote, reviewedDigest: undefined }) };
    }
    case 'SIMULATED':
      return { ok: true, job: move(job, 'simulated', event.type, now, { simulatedAtBlock: event.block.toString(10), reviewedDigest: undefined }) };
    case 'VALIDATION_FAILED':
      return {
        ok: true,
        job: move(job, 'failed', event.type, now, { error: { code: event.code, message: event.message.slice(0, 500), at: now } }),
      };
    case 'OPEN_REVIEW':
      if (isQuoteExpired(job, now)) return fail(job, 'quote_expired', 'quote expired; re-quote before review');
      return { ok: true, job: move(job, 'review', event.type, now) };
    case 'MATERIAL_CHANGED': {
      const material = MaterialSchema.parse(event.material);
      if (materialDigest(material) === materialDigest(job.material)) return { ok: true, job };
      const flow = job.kind === 'bridge' || material.destinationChainId !== undefined ? 'bridge' : 'single';
      const next = move(job, job.state === 'draft' ? 'draft' : 'validating', event.type, now, {
        material,
        flow,
        reviewedDigest: undefined,
        quote: undefined,
        simulatedAtBlock: undefined,
      });
      return { ok: true, job: next };
    }
    case 'TICK':
      if (isQuoteExpired(job, now)) {
        return { ok: true, job: move(job, 'validating', 'QUOTE_EXPIRED', now, { quote: undefined, reviewedDigest: undefined }) };
      }
      return { ok: true, job };
    case 'USER_CONFIRMED': {
      if (isQuoteExpired(job, now)) return fail(job, 'quote_expired', 'quote expired; re-quote and review again');
      if (job.simulatedAtBlock === undefined && job.quote === undefined) {
        return fail(job, 'review_required', 'nothing was quoted or simulated');
      }
      if (event.reviewedDigest !== materialDigest(job.material)) {
        return fail(job, 'digest_mismatch', 'reviewed details differ from the current transaction');
      }
      return { ok: true, job: move(job, 'authorizing', event.type, now, { reviewedDigest: event.reviewedDigest }) };
    }
    case 'USER_REJECTED':
      return { ok: true, job: move(job, 'rejected', event.type, now) };
    case 'CANCEL':
      return { ok: true, job: move(job, 'rejected', event.type, now) };
    case 'SUBMITTED':
      if (job.reviewedDigest !== materialDigest(job.material)) return fail(job, 'review_required', 'not reviewed');
      return { ok: true, job: move(job, 'submitted', event.type, now, { txHash: event.txHash }) };
    case 'INCLUDED':
      return { ok: true, job: move(job, 'confirming', event.type, now, { confirmedBlock: event.block.toString(10) }) };
    case 'FINALIZED':
      return { ok: true, job: move(job, 'finalized', event.type, now, { confirmedBlock: event.block.toString(10) }) };
    case 'REVERTED':
      return { ok: true, job: move(job, 'failed', event.type, now, { error: { code: 'reverted', message: event.message.slice(0, 500), at: now } }) };
    case 'REPLACED':
      return { ok: true, job: move(job, 'replaced', event.type, now, { replacedBy: event.by }) };
    case 'DROPPED':
      return { ok: true, job: move(job, 'dropped', event.type, now) };
    case 'SOURCE_SUBMITTED':
      if (job.reviewedDigest !== materialDigest(job.material)) return fail(job, 'review_required', 'not reviewed');
      return { ok: true, job: move(job, 'source_submitted', event.type, now, { sourceTxHash: event.txHash, txHash: event.txHash }) };
    case 'SOURCE_FINALIZED':
      return { ok: true, job: move(job, 'source_finalized', event.type, now) };
    case 'RELAYING':
      return { ok: true, job: move(job, 'relaying', event.type, now) };
    case 'DESTINATION_SUBMITTED':
      return { ok: true, job: move(job, 'destination_submitted', event.type, now, { destinationTxHash: event.txHash }) };
    case 'DESTINATION_FINALIZED':
      return { ok: true, job: move(job, 'destination_finalized', event.type, now) };
    case 'REFUNDED':
      return { ok: true, job: move(job, 'refunded', event.type, now, event.txHash ? { destinationTxHash: event.txHash } : {}) };
    case 'CLAIM_REQUIRED':
      return { ok: true, job: move(job, 'claim_required', event.type, now) };
    case 'STATUS_UNKNOWN':
      return { ok: true, job: move(job, 'unknown', event.type, now, { error: { code: 'status_unknown', message: event.message.slice(0, 500), at: now } }) };
  }
}

/**
 * A retry is always a new job, created only from an explicit user action, that must be re-validated,
 * re-quoted and re-reviewed. Only allowed from failed/dropped/rejected/replaced (never while in-flight).
 */
export function prepareUserRetry(
  prev: Job,
  input: { id: string; idempotencyKey: string; now: number; userInitiated: true },
): Job {
  if (input.userInitiated !== true) throw new Error('retries require an explicit user action');
  if (!['failed', 'dropped', 'rejected', 'replaced'].includes(prev.state)) {
    throw new Error(`cannot retry a job in state ${prev.state}`);
  }
  if (input.idempotencyKey === prev.idempotencyKey) throw new Error('a retry needs a new idempotency key');
  return createJob({ id: input.id, idempotencyKey: input.idempotencyKey, kind: prev.kind, material: prev.material, now: input.now, retryOf: prev.id });
}

export function serializeJob(job: Job): string {
  return JSON.stringify(JobSchema.parse(job));
}

/** Rehydrate; unknown/sensitive fields are rejected by the strict schema. */
export function deserializeJob(json: string): Job {
  return JobSchema.parse(JSON.parse(json));
}

/** Random idempotency key (128 bits, hex) using the platform CSPRNG. */
export function newIdempotencyKey(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
