/** G-R3: reads refuse an endpoint that answers for another chain. */
import { describe, it, expect } from 'vitest';
import { createPublicClient, custom, type PublicClient } from 'viem';
import { chainCheckedTransport, RpcChainMismatchError, wrapReadClient, getNativeBalance, toViemChain, requireChain } from './index.ts';

const ALICE = '0x000000000000000000000000000000000000a11c' as const;

function fakeRpc(chainIdHex: () => string) {
  const calls: string[] = [];
  const t = custom({
    async request({ method }: { method: string }) {
      calls.push(method);
      if (method === 'eth_chainId') return chainIdHex();
      if (method === 'eth_blockNumber') return '0x10';
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
      throw new Error(`unexpected ${method}`);
    },
  }, { retryCount: 0 });
  return { t, calls };
}

const client = (t: ReturnType<typeof chainCheckedTransport>) =>
  createPublicClient({ chain: toViemChain(requireChain(4663)), transport: t }) as PublicClient;

describe('chainCheckedTransport (G-R3)', () => {
  it('reads normally from an endpoint on the expected chain, checking the chain once', async () => {
    const { t, calls } = fakeRpc(() => '0x1237');
    const rc = wrapReadClient(4663, client(chainCheckedTransport(t, 4663)));
    const b = await getNativeBalance(rc, ALICE);
    expect(b.raw).toBe(10n ** 18n);
    await getNativeBalance(rc, ALICE);
    expect(calls.filter((m) => m === 'eth_chainId').length).toBe(1);
  });

  it('refuses every read from an endpoint that reports another chain, and sends none of them', async () => {
    const { t, calls } = fakeRpc(() => '0x1');
    const rc = wrapReadClient(4663, client(chainCheckedTransport(t, 4663)));
    const err = await getNativeBalance(rc, ALICE).catch((e: unknown) => e);
    expect(String((err as Error).message) + String((err as { cause?: unknown }).cause ?? '')).toMatch(/reports chain 1, expected 4663/);
    expect(calls).not.toContain('eth_getBalance');
    expect(calls).not.toContain('eth_blockNumber');
  });

  it('re-checks after the TTL, so an endpoint that switches chains is caught', async () => {
    let id = '0x1237';
    let clock = 0;
    const { t } = fakeRpc(() => id);
    const rc = wrapReadClient(4663, client(chainCheckedTransport(t, 4663, 1000, () => clock)));
    await getNativeBalance(rc, ALICE);
    id = '0xb67e'; // 46694, some other chain
    clock = 500;
    await getNativeBalance(rc, ALICE); // still within TTL
    clock = 1500;
    await expect(getNativeBalance(rc, ALICE)).rejects.toThrow();
  });

  it('does not cache a failed check as success', async () => {
    let fail = true;
    const { t } = fakeRpc(() => {
      if (fail) throw new Error('network down');
      return '0x1237';
    });
    const rc = wrapReadClient(4663, client(chainCheckedTransport(t, 4663)));
    await expect(getNativeBalance(rc, ALICE)).rejects.toThrow();
    fail = false;
    expect((await getNativeBalance(rc, ALICE)).raw).toBe(10n ** 18n);
  });

  it('exports a typed error', () => {
    const e = new RpcChainMismatchError(4663, 1);
    expect(e.expected).toBe(4663);
    expect(e.actual).toBe(1);
  });
});
