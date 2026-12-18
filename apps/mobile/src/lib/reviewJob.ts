/**
 * Builds a reviewed, UNSIGNED job for Activity: draft → validating → (quoted | simulated) → review. The same lifecycle
 * the swap screen uses. Nothing here signs or sends; signing hands off to the user's own wallet (WalletConnect).
 */
import { createJob, newIdempotencyKey, transition, type Job, type JobKind, type Material } from '@omega/domain';

export interface ReviewJobInput {
  kind: JobKind;
  material: Material;
  now: number;
  /** A quote the review relied on (bridge routes, swaps). */
  quote?: { quoteId: string; expiresAt: number; providerId?: string };
  /** Block of the eth_call simulation the review relied on (HoodLock). */
  simulatedBlock?: bigint;
}

export type ReviewJobResult = { ok: true; job: Job } | { ok: false; message: string };

export function buildReviewedJob(i: ReviewJobInput): ReviewJobResult {
  let job: Job;
  try {
    job = createJob({ id: `${i.kind}-${i.now.toString(36)}`, idempotencyKey: newIdempotencyKey(), kind: i.kind, material: i.material, now: i.now });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e) };
  }
  const events = [
    { type: 'START_VALIDATION' } as const,
    ...(i.quote ? [{ type: 'QUOTE_RECEIVED', quoteId: i.quote.quoteId, expiresAt: i.quote.expiresAt, ...(i.quote.providerId ? { providerId: i.quote.providerId } : {}) } as const] : []),
    ...(i.simulatedBlock !== undefined ? [{ type: 'SIMULATED', block: i.simulatedBlock } as const] : []),
    { type: 'OPEN_REVIEW' } as const,
  ];
  if (!i.quote && i.simulatedBlock === undefined) return { ok: false, message: 'a review needs a quote or a simulation first' };
  for (const ev of events) {
    const r = transition(job, ev, i.now);
    if (!r.ok) return { ok: false, message: r.message };
    job = r.job;
  }
  return { ok: true, job };
}
