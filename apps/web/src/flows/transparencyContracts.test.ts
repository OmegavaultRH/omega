import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchApiExtras } from './transparency.ts';

// The API's contract list as production serves it: null fields for a contract that is not deployed yet and for
// HoodLock's own (third-party) contract. It must be read as the API's list, not reported as "server not reachable".
const items = [
  { chainId: 4663, chain: 'Robinhood Chain', name: 'FeeCollector', address: null, status: 'not deployed', owner: 'Omega', upgradeable: false, sourceVerified: false },
  { chainId: 4663, chain: 'Robinhood Chain', name: 'HoodLock RobinhoodLocker', address: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', status: 'external (third-party, read-only)', owner: 'HoodLock (not Omega)', upgradeable: null, sourceVerified: null },
];

afterEach(() => vi.unstubAllGlobals());

describe('API contract list', () => {
  it('accepts null fields (not deployed, external contracts)', async () => {
    vi.stubGlobal('fetch', async (u: string) => (new URL(u).pathname === '/v1/contracts' ? new Response(JSON.stringify({ items })) : new Response('{}', { status: 404 })));
    const r = await fetchApiExtras('http://127.0.0.1:3500');
    expect(r.contracts?.map((c) => c.name)).toEqual(['FeeCollector', 'HoodLock RobinhoodLocker']);
    expect(r.contracts?.[1]).toMatchObject({ upgradeable: null, sourceVerified: null });
  });
  it('an unreachable API is null (the page then says so), never substitute data', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    expect((await fetchApiExtras('http://127.0.0.1:3500')).contracts).toBeNull();
  });
});
