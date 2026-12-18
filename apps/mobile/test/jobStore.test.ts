import { describe, expect, it } from 'vitest';
import { createJob, transition, type Job } from '@omega/domain';
import { JobStore, JOBS_KEY, MAX_JOBS, UnsafeJobError } from '../src/lib/jobStore';
import { MemoryKV } from '../src/lib/kv';

const A = `0x${'1'.repeat(40)}`;
const B = `0x${'2'.repeat(40)}`;
const mk = (id: string, now = 1_000): Job =>
  createJob({ id, idempotencyKey: `idem-${id}-0123456789abcdef`, kind: 'transfer', material: { chainId: 4663, from: A, to: B, assetId: 'eip155:4663/native', amountRaw: '1000' }, now });

describe('activity job persistence', () => {
  it('survives an app restart (new store, same storage)', async () => {
    const kv = new MemoryKV();
    const s1 = new JobStore(kv);
    await s1.load();
    let j = mk('job-aaaaaaaa');
    const r = transition(j, { type: 'START_VALIDATION' }, 2_000);
    if (r.ok) j = r.job;
    await s1.upsert(j);
    await s1.upsert(mk('job-bbbbbbbb', 3_000));
    const s2 = new JobStore(kv); // "restart"
    const list = await s2.load();
    expect(list.map((x) => x.id)).toEqual(['job-bbbbbbbb', 'job-aaaaaaaa']);
    expect(s2.get('job-aaaaaaaa')?.state).toBe(j.state);
  });
  it('drops invalid / foreign records on load and survives corruption', async () => {
    const kv = new MemoryKV();
    await kv.setItem(JOBS_KEY, JSON.stringify([mk('job-cccccccc'), { id: 'x', seed: 'abc' }, { ...mk('job-dddddddd'), secretKey: '00' }]));
    expect((await new JobStore(kv).load()).map((j) => j.id)).toEqual(['job-cccccccc']);
    await kv.setItem(JOBS_KEY, '{not json');
    expect(await new JobStore(kv).load()).toEqual([]);
  });
  it('strict schema refuses extra (possibly sensitive) fields', async () => {
    const s = new JobStore(new MemoryKV());
    await expect(s.upsert({ ...mk('job-eeeeeeee'), note: 'secret' } as unknown as Job)).rejects.toThrow();
  });
  it('refuses sensitive-looking text inside allowed fields', async () => {
    const s = new JobStore(new MemoryKV());
    const j = { ...mk('job-ffffffff'), error: { code: 'x', message: 'user typed their seed phrase here', at: 1 } };
    await expect(s.upsert(j)).rejects.toBeInstanceOf(UnsafeJobError);
  });
  it('caps history length', async () => {
    const s = new JobStore(new MemoryKV());
    for (let i = 0; i < MAX_JOBS + 5; i++) await s.upsert(mk(`job-${String(i).padStart(8, '0')}`, i));
    expect(s.list()).toHaveLength(MAX_JOBS);
  });
});
