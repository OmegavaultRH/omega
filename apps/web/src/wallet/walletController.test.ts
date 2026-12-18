import { describe, expect, it } from 'vitest';
import type { Material } from '@omega/domain';
import { createWalletController } from './walletController.ts';
import { createJobStore } from '../jobs/jobStore.ts';
import { QueryCache } from '../data/queryCache.ts';
import { openReview } from '../flows/execute.ts';
import type { KV } from '../lib/persist.ts';

const kv = (): KV => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};
const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';

/** EIP-1193 provider announced through EIP-6963, like an injected wallet extension. */
function mockWallet(target: EventTarget) {
  const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
  let chainId = '0x1237';
  let accounts = [A];
  const sent: unknown[] = [];
  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return accounts;
        case 'eth_chainId':
          return chainId;
        case 'eth_sendTransaction':
          sent.push(params?.[0]);
          throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
        default:
          throw Object.assign(new Error('unsupported'), { code: 4200 });
      }
    },
    on(ev: string, l: (...a: unknown[]) => void) {
      listeners.set(ev, [...(listeners.get(ev) ?? []), l]);
    },
    removeListener() {},
  };
  const info = { uuid: '0b5e6c1a-7a4f-4c3e-9d2b-8f1e2a3b4c5d', name: 'Mock Wallet', icon: 'data:image/svg+xml,<svg/>', rdns: 'test.omega.mock' };
  const announce = () => target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  target.addEventListener('eip6963:requestProvider', announce);
  return {
    info,
    sent,
    emit(ev: string, v: unknown) {
      if (ev === 'chainChanged') chainId = v as string;
      if (ev === 'accountsChanged') accounts = v as string[];
      for (const l of listeners.get(ev) ?? []) l(v);
    },
  };
}

const material: Material = { chainId: 4663, from: A, to: '0xcaf681a66d020601342297493863e78c959e5cb2', assetId: '4663:native', amountRaw: '1', valueRaw: '1', calldataHash: '0x' };

describe('wallet controller (EIP-6963 + EIP-1193)', () => {
  it('discovers an announced wallet, connects and binds to chain/account/epoch', async () => {
    const target = new EventTarget();
    const w = mockWallet(target);
    const ctl = createWalletController({ jobs: createJobStore(kv()), cache: new QueryCache(), target });
    expect(ctl.store.get().wallets.map((x) => x.name)).toEqual(['Mock Wallet']);
    await ctl.connect(w.info.uuid);
    expect(ctl.store.get()).toMatchObject({ status: 'connected', chainId: 4663, account: A });
    expect(ctl.binding()).toMatchObject({ chainId: 4663, account: A });
  });

  it('chain change invalidates cached quotes and sends reviews back to validation', async () => {
    const target = new EventTarget();
    const w = mockWallet(target);
    const jobs = createJobStore(kv(), () => 1_000);
    const cache = new QueryCache();
    const ctl = createWalletController({ jobs, cache, target, now: () => 2_000 });
    await ctl.connect(w.info.uuid);
    await cache.fetch('quote:swap:a', async () => ({ data: 'q', source: 's' }));
    await cache.fetch('wallet:bal', async () => ({ data: 1, source: 's' }));
    await cache.fetch('hoodlock:x', async () => ({ data: 1, source: 's' }));
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    const before = ctl.store.get().epoch;
    w.emit('accountsChanged', [B]);
    expect(ctl.store.get()).toMatchObject({ account: B, lastInvalidation: { reason: 'accountsChanged', invalidatedJobs: 1 } });
    expect(ctl.store.get().epoch).toBeGreaterThan(before);
    expect(cache.get('quote:swap:a').status).toBe('idle');
    expect(cache.get('wallet:bal').status).toBe('idle');
    expect(cache.get('hoodlock:x').status).toBe('success');
    expect(jobs.get(rec.job.id)!.job.state).toBe('validating');
    w.emit('chainChanged', '0x1');
    expect(ctl.store.get().chainId).toBe(1);
  });

  it('a binding taken before a change is refused by the session (stale review cannot be signed)', async () => {
    const target = new EventTarget();
    const w = mockWallet(target);
    const ctl = createWalletController({ jobs: createJobStore(kv()), cache: new QueryCache(), target });
    await ctl.connect(w.info.uuid);
    const b = ctl.binding();
    w.emit('chainChanged', '0x7a69');
    await expect(ctl.session()!.sendTransaction(b, { to: A, value: 1n })).rejects.toMatchObject({ code: 'stale_binding' });
    expect(w.sent).toHaveLength(0);
  });

  it('disconnect forgets the session and cancels open reviews', async () => {
    const target = new EventTarget();
    const w = mockWallet(target);
    const jobs = createJobStore(kv(), () => 1_000);
    const ctl = createWalletController({ jobs, cache: new QueryCache(), target });
    await ctl.connect(w.info.uuid);
    const rec = openReview(jobs, { kind: 'swap', material, meta: { title: 'Swap', route: '/swap' }, quote: { quoteId: 'q', expiresAt: 60_000 } }, 1_000);
    ctl.disconnect();
    expect(ctl.store.get()).toMatchObject({ status: 'disconnected', account: null });
    expect(jobs.get(rec.job.id)!.job.state).toBe('rejected');
  });
});
