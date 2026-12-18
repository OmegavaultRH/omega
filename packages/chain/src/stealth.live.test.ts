/**
 * Live READ-ONLY check of the ERC-5564 Announcer and ERC-6538 Registry on Robinhood Chain mainnet (4663).
 * Skipped unless OMEGA_LIVE=1. eth_getCode / eth_call / eth_getLogs only; never signs or sends.
 *   OMEGA_LIVE=1 pnpm vitest run packages/chain/src/stealth.live.test.ts
 */
import { describe, expect, it } from 'vitest';
import { createReadClient } from './read.ts';
import { ERC5564_ANNOUNCER_ADDRESS, ERC6538_REGISTRY_ABI, ERC6538_REGISTRY_ADDRESS, readStealthMetaAddress, scanAnnouncementLogs, STEALTH_DEPLOYMENTS } from './stealth.ts';

const LIVE = process.env.OMEGA_LIVE === '1';
const log = (...a: unknown[]) => console.log('[live]', ...a);

describe.skipIf(!LIVE)('ERC-5564 / ERC-6538 on Robinhood Chain mainnet (live, read-only)', () => {
  const rc = createReadClient(4663, { timeoutMs: 30_000 });

  it('both singletons have code and the registry domain separator is the expected one', async () => {
    const [a, r] = await Promise.all([rc.client.getCode({ address: ERC5564_ANNOUNCER_ADDRESS }), rc.client.getCode({ address: ERC6538_REGISTRY_ADDRESS })]);
    expect((a ?? '0x').length).toBeGreaterThan(1000);
    expect((r ?? '0x').length).toBeGreaterThan(6000);
    const ds = await rc.client.readContract({ address: ERC6538_REGISTRY_ADDRESS, abi: ERC6538_REGISTRY_ABI, functionName: 'DOMAIN_SEPARATOR' });
    expect(ds).toBe('0xb4b198312994e495647cd27bed0033671c4d015953b9c93de02425b3ab9f4cc7');
    expect(await readStealthMetaAddress(rc, '0x000000000000000000000000000000000000dEaD')).toBeNull();
  }, 60_000);

  it('scans the full announcement history in bounded pages', async () => {
    const from = STEALTH_DEPLOYMENTS[4663]!.firstAnnouncementBlock!;
    const r = await scanAnnouncementLogs(rc, { fromBlock: from, pageSize: 10_000_000n, maxPages: 30 });
    log('announcements', { count: r.announcements.length, malformed: r.malformed, scannedTo: r.scannedTo, complete: r.complete, errors: r.errors });
    expect(r.errors).toEqual([]);
    expect(r.complete).toBe(true);
    expect(r.announcements.length).toBeGreaterThanOrEqual(1);
    expect(r.announcements[0]!.blockNumber).toBe(from);
  }, 300_000);
});
