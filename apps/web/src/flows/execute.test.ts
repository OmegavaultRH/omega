import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { WalletSessionError, type SessionBinding } from '@omega/chain';
import type { Material } from '@omega/domain';
import { createJobStore } from '../jobs/jobStore.ts';
import { authorizeAndSubmit, openReview, type WalletPort } from './execute.ts';
import type { KV } from '../lib/persist.ts';

const kv = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};
const USER = '0x1111111111111111111111111111111111111111' as const;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as const;
const material: Material = { chainId: 4663, from: USER, to: ROUTER, assetId: '4663:native', amountRaw: '5', valueRaw: '5', calldataHash: keccak256('0x5ae401dc') };
const tx = { chainId: 4663, to: ROUTER, data: '0x5ae401dc' as const, value: 5n };

function port(behavior: 'ok' | 'reject' | 'stale', calls: unknown[] = []): WalletPort {
  const b: SessionBinding = { epoch: 1, chainId: 4663, account: USER };
  return {
    binding: () => b,
    async send(_b, t) {
      calls.push(t);
      if (behavior === 'reject') throw new WalletSessionError('user_rejected', 'request declined in wallet');
      if (behavior === 'stale') throw new WalletSessionError('stale_binding', 'chain or account changed since review');
      return `0x${'c'.repeat(64)}`;
    },
  };
}

describe('authorize and submit', () => {
  it('opens review via the lifecycle and submits only after the digest matches', async () => {
    const jobs = createJobStore(kv(), () => 1_000);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    expect(rec.job.state).toBe('review');
    const calls: unknown[] = [];
    const out = await authorizeAndSubmit(jobs, rec.job.id, material, tx, port('ok', calls), () => 2_000);
    expect(out).toEqual({ status: 'submitted', txHash: `0x${'c'.repeat(64)}` });
    expect(calls).toEqual([{ to: ROUTER, data: '0x5ae401dc', value: 5n }]);
    expect(jobs.get(rec.job.id)!.job.state).toBe('submitted');
  });

  it('wallet rejection (4001) ends the job as rejected; nothing is retried', async () => {
    const jobs = createJobStore(kv(), () => 1_000);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    const calls: unknown[] = [];
    expect(await authorizeAndSubmit(jobs, rec.job.id, material, tx, port('reject', calls), () => 2_000)).toEqual({ status: 'rejected' });
    expect(calls).toHaveLength(1);
    expect(jobs.get(rec.job.id)!.job.state).toBe('rejected');
    expect((await authorizeAndSubmit(jobs, rec.job.id, material, tx, port('ok', calls), () => 3_000)).status).toBe('blocked');
    expect(calls).toHaveLength(1);
  });

  it('blocks when the material changed after review, the quote expired, or the chain differs', async () => {
    const jobs = createJobStore(kv(), () => 1_000);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 1_500 } }, 1_000);
    expect(await authorizeAndSubmit(jobs, rec.job.id, { ...material, amountRaw: '6' }, tx, port('ok'), () => 1_200)).toMatchObject({ status: 'blocked', code: 'digest_mismatch' });
    expect(await authorizeAndSubmit(jobs, rec.job.id, material, { ...tx, chainId: 1 }, port('ok'), () => 1_200)).toMatchObject({ status: 'blocked', code: 'payload_mismatch' });
    expect(await authorizeAndSubmit(jobs, rec.job.id, material, tx, port('ok'), () => 1_600)).toMatchObject({ status: 'blocked', code: 'quote_expired' });
  });

  it('a stale session binding fails the job without sending', async () => {
    const jobs = createJobStore(kv(), () => 1_000);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    const out = await authorizeAndSubmit(jobs, rec.job.id, material, tx, port('stale'), () => 2_000);
    expect(out.status).toBe('failed');
    expect(jobs.get(rec.job.id)!.job).toMatchObject({ state: 'failed', error: { code: 'stale_binding' } });
  });
});
