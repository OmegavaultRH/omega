import { describe, expect, it } from 'vitest';
import {
  ALLOWED,
  TERMINAL_STATES,
  TX_STATES,
  createJob,
  deserializeJob,
  materialDigest,
  newIdempotencyKey,
  prepareUserRetry,
  serializeJob,
  transition,
  type Job,
  type Material,
  type TxEvent,
} from './lifecycle.ts';

const A = '0x' + '11'.repeat(20);
const B = '0x' + '22'.repeat(20);
const H = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const material: Material = { chainId: 46630, from: A, to: B, assetId: '46630:native', amountRaw: '1000' };

function ok(job: Job, e: TxEvent, now = 1_000): Job {
  const r = transition(job, e, now);
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  return r.job;
}

function toReview(now = 1_000): Job {
  let j = createJob({ id: 'j1', idempotencyKey: newIdempotencyKey(), kind: 'transfer', material, now });
  j = ok(j, { type: 'START_VALIDATION' }, now);
  j = ok(j, { type: 'SIMULATED', block: 100n }, now);
  j = ok(j, { type: 'OPEN_REVIEW' }, now);
  return j;
}

describe('transaction lifecycle', () => {
  it('happy path single-chain', () => {
    let j = toReview();
    j = ok(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) });
    expect(j.state).toBe('authorizing');
    j = ok(j, { type: 'SUBMITTED', txHash: H });
    j = ok(j, { type: 'INCLUDED', block: 101n });
    j = ok(j, { type: 'FINALIZED', block: 101n });
    expect(j.state).toBe('finalized');
    expect(j.history.map((h) => h.to)).toEqual(['validating', 'simulated', 'review', 'authorizing', 'submitted', 'confirming', 'finalized']);
  });

  it('terminal states accept nothing', () => {
    for (const s of TERMINAL_STATES) expect(ALLOWED[s]).toEqual([]);
    let j = toReview();
    j = ok(j, { type: 'USER_REJECTED' });
    const r = transition(j, { type: 'START_VALIDATION' }, 2_000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('terminal');
  });

  it('material change invalidates review', () => {
    const j = toReview();
    const digest = materialDigest(j.material);
    const changed = ok(j, { type: 'MATERIAL_CHANGED', material: { ...material, amountRaw: '2000' } });
    expect(changed.state).toBe('validating');
    expect(changed.reviewedDigest).toBeUndefined();
    expect(changed.simulatedAtBlock).toBeUndefined();
    // stale digest cannot authorize even after re-simulation
    let k = ok(changed, { type: 'SIMULATED', block: 120n });
    k = ok(k, { type: 'OPEN_REVIEW' });
    const r = transition(k, { type: 'USER_CONFIRMED', reviewedDigest: digest }, 1_000);
    expect(r.ok === false && r.code).toBe('digest_mismatch');
  });

  it('identical material is a no-op', () => {
    const j = toReview();
    expect(ok(j, { type: 'MATERIAL_CHANGED', material: { ...material } })).toBe(j);
  });

  it('cannot change after submission', () => {
    let j = toReview();
    j = ok(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) });
    j = ok(j, { type: 'SUBMITTED', txHash: H });
    const r = transition(j, { type: 'MATERIAL_CHANGED', material: { ...material, to: A } }, 1_000);
    expect(r.ok === false && r.code).toBe('post_submission_change');
  });

  it('quote expiry forces re-quote and blocks confirmation', () => {
    let j = createJob({ id: 'q', idempotencyKey: newIdempotencyKey(), kind: 'swap', material, now: 0 });
    j = ok(j, { type: 'START_VALIDATION' }, 0);
    expect(transition(j, { type: 'QUOTE_RECEIVED', quoteId: 'x', expiresAt: 10 }, 10).ok).toBe(false);
    j = ok(j, { type: 'QUOTE_RECEIVED', quoteId: 'q1', expiresAt: 30_000 }, 0);
    j = ok(j, { type: 'OPEN_REVIEW' }, 1_000);
    const late = transition(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) }, 30_000);
    expect(late.ok === false && late.code).toBe('quote_expired');
    const ticked = ok(j, { type: 'TICK' }, 30_001);
    expect(ticked.state).toBe('validating');
    expect(ticked.quote).toBeUndefined();
    expect(ok(j, { type: 'TICK' }, 29_000)).toBe(j);
  });

  it('cannot skip review', () => {
    let j = createJob({ id: 'x', idempotencyKey: newIdempotencyKey(), kind: 'transfer', material, now: 0 });
    j = ok(j, { type: 'START_VALIDATION' });
    expect(transition(j, { type: 'SUBMITTED', txHash: H }, 1).ok).toBe(false);
    expect(transition(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }, 1).ok).toBe(false);
  });

  it('bridge path and outcomes', () => {
    const bm: Material = { ...material, destinationChainId: 4663 };
    let j = createJob({ id: 'b', idempotencyKey: newIdempotencyKey(), kind: 'bridge', material: bm, now: 0 });
    expect(j.flow).toBe('bridge');
    j = ok(j, { type: 'START_VALIDATION' });
    j = ok(j, { type: 'QUOTE_RECEIVED', quoteId: 'b1', expiresAt: 99_999 });
    j = ok(j, { type: 'OPEN_REVIEW' });
    j = ok(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(bm) });
    expect(transition(j, { type: 'SUBMITTED', txHash: H }, 1).ok).toBe(false);
    j = ok(j, { type: 'SOURCE_SUBMITTED', txHash: H });
    expect(transition(j, { type: 'DESTINATION_FINALIZED', block: 1n }, 1).ok).toBe(false);
    j = ok(j, { type: 'SOURCE_FINALIZED', block: 5n });
    j = ok(j, { type: 'RELAYING' });
    const unk = ok(j, { type: 'STATUS_UNKNOWN', message: 'provider unreachable' });
    expect(unk.state).toBe('unknown');
    const resolved = ok(unk, { type: 'DESTINATION_FINALIZED', block: 9n });
    expect(resolved.state).toBe('destination_finalized');
    expect(ok(j, { type: 'REFUNDED' }).state).toBe('refunded');
    const claim = ok(j, { type: 'CLAIM_REQUIRED' });
    expect(ok(claim, { type: 'DESTINATION_SUBMITTED', txHash: H }).state).toBe('destination_submitted');
  });

  it('retry is a new user-initiated job that needs review again', () => {
    let j = toReview();
    j = ok(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) });
    j = ok(j, { type: 'SUBMITTED', txHash: H });
    j = ok(j, { type: 'DROPPED' });
    expect(() => prepareUserRetry(j, { id: 'r', idempotencyKey: j.idempotencyKey, now: 5, userInitiated: true })).toThrow();
    const r = prepareUserRetry(j, { id: 'r', idempotencyKey: newIdempotencyKey(), now: 5, userInitiated: true });
    expect(r.state).toBe('draft');
    expect(r.retryOf).toBe(j.id);
    expect(r.reviewedDigest).toBeUndefined();
    expect(() => prepareUserRetry(toReview(), { id: 'r2', idempotencyKey: newIdempotencyKey(), now: 5, userInitiated: true })).toThrow();
  });

  it('serializes and rehydrates; rejects sensitive extra fields', () => {
    let j = toReview();
    j = ok(j, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(j.material) });
    const back = deserializeJob(serializeJob(j));
    expect(back).toEqual(JSON.parse(JSON.stringify(j)));
    const tampered = JSON.stringify({ ...JSON.parse(serializeJob(j)), privateKey: '0xdead' });
    expect(() => deserializeJob(tampered)).toThrow();
    const tampered2 = JSON.parse(serializeJob(j));
    tampered2.material.signature = '0x00';
    expect(() => deserializeJob(JSON.stringify(tampered2))).toThrow();
  });

  it('exhaustive: every (state, event) pair outside ALLOWED is rejected', () => {
    const events: TxEvent[] = [
      { type: 'START_VALIDATION' }, { type: 'QUOTE_RECEIVED', quoteId: 'q', expiresAt: 1e12 }, { type: 'SIMULATED', block: 1n },
      { type: 'VALIDATION_FAILED', code: 'x', message: 'x' }, { type: 'OPEN_REVIEW' }, { type: 'TICK' },
      { type: 'USER_REJECTED' }, { type: 'SUBMITTED', txHash: H }, { type: 'INCLUDED', block: 1n }, { type: 'FINALIZED', block: 1n },
      { type: 'REVERTED', message: 'x' }, { type: 'REPLACED', by: H }, { type: 'DROPPED' }, { type: 'CANCEL' },
      { type: 'SOURCE_SUBMITTED', txHash: H }, { type: 'SOURCE_FINALIZED', block: 1n }, { type: 'RELAYING' },
      { type: 'DESTINATION_SUBMITTED', txHash: H }, { type: 'DESTINATION_FINALIZED', block: 1n }, { type: 'REFUNDED' },
      { type: 'CLAIM_REQUIRED' }, { type: 'STATUS_UNKNOWN', message: 'x' },
    ];
    const base = toReview();
    for (const state of TX_STATES) {
      const j: Job = { ...base, state };
      for (const e of events) {
        const r = transition(j, e, 1_000);
        if (!ALLOWED[state].includes(e.type)) expect(r.ok, `${state} + ${e.type}`).toBe(false);
      }
    }
  });
});
