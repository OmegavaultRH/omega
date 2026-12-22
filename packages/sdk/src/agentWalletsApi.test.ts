/** Agent wallet index methods of the public API client: request paths, input validation, response validation. */
import { describe, it, expect } from 'vitest';
import { ApiError, createRevenueApiClient } from './revenueApi.ts';

const W = '0x' + '22'.repeat(20);
const OWNER = '0x' + 'AB'.repeat(20);
const TX = '0x' + 'cd'.repeat(32);
const H = '0x' + '91'.repeat(32);

function client(body: unknown, status = 200) {
  const urls: string[] = [];
  const fetch = (async (u: URL | string) => {
    urls.push(String(u));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { c: createRevenueApiClient({ baseUrl: 'https://api.example/', fetch }), urls };
}

describe('agent wallet index client', () => {
  it('agentWalletsOf: lower-cased owner in the path, limit/cursor in the query, numbers as bigint', async () => {
    const { c, urls } = client({ chainId: 8453, items: [{ wallet: W, factory: '0x' + 'f2'.repeat(20), version: 2, blockNumber: '73400000', txHash: TX }], nextCursor: 'abc', indexedTo: '73500000' });
    const r = await c.agentWalletsOf(8453, OWNER, { limit: 10, cursor: 'abc' });
    expect(urls[0]).toBe(`https://api.example/v1/agent-wallets/8453/owner/${OWNER.toLowerCase()}?limit=10&cursor=abc`);
    expect(r.items[0]).toEqual({ wallet: W, factory: '0x' + 'f2'.repeat(20), version: 2, blockNumber: 73_400_000n, txHash: TX });
    expect(r.indexedTo).toBe(73_500_000n);
    expect(r.nextCursor).toBe('abc');
  });

  it('agentWalletProposals and agentWalletNotes parse ids, expiry and uint256 notes', async () => {
    const p = client({ chainId: 4663, items: [{ hash: H, id: '3', agent: W, expiresAt: '1800000000', blockNumber: '5', txHash: TX, status: 'pending' }], nextCursor: null, indexedTo: '9' });
    const r = await p.c.agentWalletProposals(4663, W);
    expect(p.urls[0]).toBe(`https://api.example/v1/agent-wallets/4663/${W}/proposals`);
    expect(r.items[0]).toMatchObject({ hash: H, id: 3n, expiresAt: 1_800_000_000n, status: 'pending' });
    const big = (2n ** 255n + 1n).toString();
    const n = client({ chainId: 4663, items: [{ note: big, allowed: false, used: true, blockNumber: '5', txHash: TX }], nextCursor: null, indexedTo: '9' });
    const notes = await n.c.agentWalletNotes(4663, W);
    expect(n.urls[0]).toBe(`https://api.example/v1/agent-wallets/4663/${W}/notes`);
    expect(notes.items[0]!.note).toBe(2n ** 255n + 1n);
    expect(notes.items[0]!.used).toBe(true);
  });

  it('rejects bad inputs before any request', async () => {
    const { c, urls } = client({});
    for (const call of [
      () => c.agentWalletsOf(8453, '0x123'),
      () => c.agentWalletsOf(8453, `${W}/../../v1/meta`),
      () => c.agentWalletsOf(0, OWNER),
      () => c.agentWalletsOf(1.5, OWNER),
      () => c.agentWalletProposals(8453, `${W}?limit=1`),
      () => c.agentWalletNotes(Number.NaN, W),
    ]) await expect(call()).rejects.toMatchObject({ code: 'invalid_request' });
    expect(urls).toEqual([]);
  });

  it('rejects responses that do not match the contract (unknown status, calldata-free shape, bad numbers)', async () => {
    const base = { hash: H, id: '3', agent: W, expiresAt: '1', blockNumber: '5', txHash: TX, status: 'pending' };
    for (const item of [{ ...base, status: 'expired' }, { ...base, id: '-1' }, { ...base, txHash: '0x12' }, { ...base, agent: 'nope' }]) {
      await expect(client({ chainId: 1, items: [item], nextCursor: null, indexedTo: '1' }).c.agentWalletProposals(1, W)).rejects.toMatchObject({ code: 'invalid_response' });
    }
    await expect(client({ chainId: 1, items: [], nextCursor: null }).c.agentWalletsOf(1, OWNER)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('maps 404 not_indexed to ApiError', async () => {
    const e = await client({ error: { code: 'not_found', message: 'agent wallets are not indexed on chain 8453', requestId: 'r' } }, 404).c.agentWalletsOf(8453, OWNER).catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect([e.status, e.code]).toEqual([404, 'not_found']);
  });
});
