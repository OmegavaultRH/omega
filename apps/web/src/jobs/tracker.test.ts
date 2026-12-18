import { describe, expect, it } from 'vitest';
import { materialDigest, type Material } from '@omega/domain';
import { createJobStore } from './jobStore.ts';
import { pollDelay, trackOnce, trackPass, type FinalityFn } from './tracker.ts';
import type { KV } from '../lib/persist.ts';

const kv = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};
const material: Material = { chainId: 31337, from: '0x1111111111111111111111111111111111111111', to: '0x2222222222222222222222222222222222222222', assetId: '31337:native', amountRaw: '1', valueRaw: '1', calldataHash: '0x' };

function submitted(s: ReturnType<typeof createJobStore>) {
  const { job } = s.create({ kind: 'vault_deposit', material, meta: { title: 't', route: '/vaults' }, now: 1 });
  for (const ev of [{ type: 'START_VALIDATION' }, { type: 'SIMULATED', block: 1n }, { type: 'OPEN_REVIEW' }, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(material) }, { type: 'SUBMITTED', txHash: `0x${'b'.repeat(64)}` }] as const) {
    const r = s.dispatch(job.id, ev as never, 1);
    if (!r.ok) throw new Error(r.message);
  }
  return job.id;
}

describe('tracker', () => {
  it('inks a job only when its block is finalized', async () => {
    const s = createJobStore(kv(), () => 1);
    const id = submitted(s);
    let status: Awaited<ReturnType<FinalityFn>> = { status: 'soft', blockNumber: 10n };
    const f: FinalityFn = async () => status;
    expect(await trackOnce(s, f, () => 2)).toEqual([]);
    expect(s.get(id)!.job.state).toBe('confirming');
    status = { status: 'finalized', blockNumber: 10n };
    expect(await trackOnce(s, f, () => 3)).toEqual([id]);
    expect(s.get(id)!.job.state).toBe('finalized');
  });

  it('marks reverted transactions failed and tolerates RPC errors', async () => {
    const s = createJobStore(kv(), () => 1);
    const id = submitted(s);
    await trackOnce(s, async () => {
      throw new Error('rpc down');
    });
    expect(s.get(id)!.job.state).toBe('submitted');
    await trackOnce(s, async () => ({ status: 'soft', blockNumber: 5n, reverted: true }));
    expect(s.get(id)!.job.state).toBe('failed');
  });

  it('marks a mined transaction confirmed at once (no wait for Ethereum finality); fast passes skip confirmed jobs', async () => {
    const s = createJobStore(kv(), () => 1);
    const id = submitted(s);
    expect(pollDelay(s)).toBe(1_000);
    const calls: string[] = [];
    const f: FinalityFn = async (_c, h) => (calls.push(h), { status: 'soft', blockNumber: 7n });
    const r = await trackPass(s, f, () => 2, { onlySubmitted: true });
    expect(r.included).toEqual([id]);
    expect(s.get(id)!.job.state).toBe('confirming');
    expect(s.get(id)!.job.confirmedBlock).toBe('7');
    // Confirmed: only the slow finality pass looks at it again.
    expect(pollDelay(s)).toBe(15_000);
    await trackPass(s, f, () => 3, { onlySubmitted: true });
    expect(calls).toHaveLength(1);
  });
});
