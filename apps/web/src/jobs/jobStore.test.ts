import { describe, expect, it } from 'vitest';
import { materialDigest, type Material } from '@omega/domain';
import { createJobStore } from './jobStore.ts';
import { NS, type KV } from '../lib/persist.ts';

function memKV(): KV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const A = '0x1111111111111111111111111111111111111111' as const;
const B = '0x2222222222222222222222222222222222222222' as const;
const material: Material = { chainId: 4663, from: A, to: '0xcaf681a66d020601342297493863e78c959e5cb2', assetId: '4663:native', amountRaw: '1000', valueRaw: '1000', calldataHash: '0xabcd' };
const meta = { title: 'Swap', route: '/swap' };

function toReview(s: ReturnType<typeof createJobStore>, now = 1_000) {
  const { job } = s.create({ kind: 'swap', material, meta, now });
  s.dispatch(job.id, { type: 'START_VALIDATION' }, now);
  s.dispatch(job.id, { type: 'QUOTE_RECEIVED', quoteId: 'q1', expiresAt: now + 30_000 }, now);
  s.dispatch(job.id, { type: 'OPEN_REVIEW' }, now);
  return job.id;
}

describe('job store', () => {
  it('persists non-sensitive jobs and rehydrates them', () => {
    const kv = memKV();
    const s = createJobStore(kv, () => 1_000);
    const id = toReview(s);
    const stored = kv.data.get(NS + 'jobs')!;
    expect(stored).not.toMatch(/seed|secret|signature|passphrase/i);
    const s2 = createJobStore(kv, () => 2_000);
    expect(s2.get(id)?.job.state).toBe('review');
    expect(s2.restoreReport).toMatchObject({ restored: 1, rejected: 0 });
  });

  it('rejects records carrying unknown (possibly sensitive) fields on rehydrate', () => {
    const kv = memKV();
    const s = createJobStore(kv, () => 1_000);
    toReview(s);
    const arr = JSON.parse(kv.data.get(NS + 'jobs')!);
    const job = JSON.parse(arr[0].job);
    job.privateKey = '0xdead';
    arr[0].job = JSON.stringify(job);
    kv.data.set(NS + 'jobs', JSON.stringify(arr));
    const s2 = createJobStore(kv, () => 2_000);
    expect(s2.list()).toHaveLength(0);
    expect(s2.restoreReport.rejected).toBe(1);
  });

  it('account change sends reviewed jobs back to validation (re-quote + re-review)', () => {
    const s = createJobStore(memKV(), () => 1_000);
    const id = toReview(s);
    const touched = s.onSessionChange({ account: B, chainId: 4663 }, 'changed account', 1_500);
    expect(touched).toEqual([id]);
    const j = s.get(id)!;
    expect(j.job.state).toBe('validating');
    expect(j.job.reviewedDigest).toBeUndefined();
    expect(j.job.quote).toBeUndefined();
    expect(j.job.material.from).toBe(B);
    expect(j.meta.endedReason).toMatch(/review required again/);
  });

  it('chain change with the same account cancels the review (material digest unchanged)', () => {
    const s = createJobStore(memKV(), () => 1_000);
    const id = toReview(s);
    s.onSessionChange({ account: A, chainId: 1 }, 'changed network', 1_500);
    expect(s.get(id)!.job.state).toBe('rejected');
  });

  it('disconnect cancels pre-submission jobs; a job waiting in the wallet fails as session_changed', () => {
    const s = createJobStore(memKV(), () => 1_000);
    const a = toReview(s);
    const b = toReview(s);
    s.dispatch(b, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }, 1_100);
    expect(s.get(b)!.job.state).toBe('authorizing');
    s.onSessionChange({ account: null, chainId: null }, 'disconnected', 1_200);
    expect(s.get(a)!.job.state).toBe('rejected');
    expect(s.get(b)!.job).toMatchObject({ state: 'failed', error: { code: 'session_changed' } });
  });

  it('never touches submitted jobs on session change', () => {
    const s = createJobStore(memKV(), () => 1_000);
    const id = toReview(s);
    s.dispatch(id, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }, 1_100);
    s.dispatch(id, { type: 'SUBMITTED', txHash: `0x${'a'.repeat(64)}` }, 1_200);
    s.onSessionChange({ account: null, chainId: null }, 'disconnected', 1_300);
    expect(s.get(id)!.job.state).toBe('submitted');
    expect(() => s.remove(id)).toThrow(/cannot be removed/);
  });

  it('flags a job that was waiting for the wallet when the page closed as interrupted (never re-sent)', () => {
    const kv = memKV();
    const s = createJobStore(kv, () => 1_000);
    const id = toReview(s);
    s.dispatch(id, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }, 1_100);
    const s2 = createJobStore(kv, () => 5_000);
    expect(s2.get(id)!.job.state).toBe('authorizing');
    expect(s2.get(id)!.meta.interrupted).toBe(true);
    expect(s2.restoreReport.interrupted).toBe(1);
  });

  it('expires abandoned drafts after 24 h but keeps finished jobs', () => {
    const kv = memKV();
    const s = createJobStore(kv, () => 1_000);
    s.create({ kind: 'swap', material, meta, now: 1_000 });
    const done = toReview(s);
    s.dispatch(done, { type: 'USER_REJECTED' }, 1_000);
    const s2 = createJobStore(kv, () => 1_000 + 25 * 3600_000);
    expect(s2.list().map((x) => x.job.id)).toEqual([done]);
  });

  it('retry is an explicit new job that must be reviewed again', () => {
    const s = createJobStore(memKV(), () => 1_000);
    const id = toReview(s);
    s.dispatch(id, { type: 'USER_REJECTED' }, 1_100);
    const r = s.retry(id, 1_200);
    expect(r.job.id).not.toBe(id);
    expect(r.job.state).toBe('draft');
    expect(r.job.retryOf).toBe(id);
    expect(r.job.idempotencyKey).not.toBe(s.get(id)!.job.idempotencyKey);
  });
});
