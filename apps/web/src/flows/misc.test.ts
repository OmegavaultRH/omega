import { describe, expect, it } from 'vitest';
import { splitOf } from '@omega/domain';
import { ECONOMICS_LIVE } from '@omega/domain';
import { datasetJson, demoDataset, exportFileName, flowBranches, isEmptyLive, periodRange, receiptsCsv, contractRegistry } from './transparency.ts';
import { inspectBackup, OXBOW_GATES, VISIBILITY } from './privacy.ts';
import { buildDiagnostics, diagnosticsText } from './diagnostics.ts';
import { summarizeHoldings, vaultHolding } from './overview.ts';
import { rangeStatus, PROTECTED_DEFINITION } from './liquidity.ts';
import { eligibilityReason, ELIGIBILITY_RULES } from './rewards.ts';
import { DEFAULT_SETTINGS } from '../state/settings.ts';
import type { Holding } from '@omega/domain';

describe('transparency', () => {
  const d = demoDataset();
  it('demo dataset uses the real 40/50/10 cumulative-floor split and is labeled DEMO everywhere', () => {
    const a = d.summary.byAsset[0]!;
    const settled = d.receipts.filter((r) => r.status === 'settled').reduce((s, r) => s + r.asset.amount, 0n);
    expect(a.realized).toBe(settled);
    const exp = splitOf(settled);
    expect(a.allocated).toEqual({ hoodlock: exp.hoodlock, lockers: exp.lockers, team: exp.team, dust: exp.dust });
    expect(a.allocated.hoodlock + a.allocated.lockers + a.allocated.team + a.allocated.dust).toBe(a.realized);
    expect(d.mode).toBe('demo');
    expect(exportFileName(d, 'csv')).toMatch(/DEMO/);
    expect(datasetJson(d)).toMatch(/DEMO DATA/);
    expect(receiptsCsv(d).split('\n')[1]).toMatch(/^demo,/);
    expect(d.buybacks[0]!.burn.status).toBe('none');
    expect(d.epochs.every((e) => e.totalEligibleWeight === null && e.claimed === null)).toBe(true);
  });

  it('flow branches carry bps and purpose; dust is shown separately', () => {
    const b = flowBranches(d.summary.byAsset[0]!);
    expect(b.map((x) => x.bps)).toEqual([4000, 5000, 1000, null]);
  });

  it('CSV neutralizes formula injection', () => {
    const evil = { ...d, receipts: [{ ...d.receipts[0]!, sourceProduct: '=HYPERLINK("http://x")' }] };
    expect(receiptsCsv(evil)).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it('period ranges and empty detection', () => {
    expect(periodRange('all', 0)).toEqual({ to: '1970-01-01T00:00:00.000Z' });
    expect(periodRange('7d', 7 * 86_400_000).from).toBe('1970-01-01T00:00:00.000Z');
    expect(isEmptyLive({ ...d, mode: 'live', summary: { ...d.summary, byAsset: [] }, receipts: [], buybacks: [], epochs: [] })).toBe(true);
  });

  it('registry never invents an Omega deployment', () => {
    const r = contractRegistry();
    // Deployed 2026-12-15 from the published deployments file; the deferred ones stay "Not deployed".
    expect(r.find((x) => x.name === 'FeeCollector')).toMatchObject({ address: '0x94A4c869f80da278305D91D6D46985E10A89CD82', status: 'Deployed' });
    expect(r.find((x) => x.name === 'OmegaVaultFactory')).toMatchObject({ address: '0x7F9886a33174c28678Ada1AAc27CB648c80aa331', status: 'Deployed' });
    // The economics add-ons count only once their own deployments files are published (economics.json, rewards.json).
    const on = (names: string[], live: boolean) => r.filter((x) => names.includes(x.name)).every((x) => (live ? x.address !== null && x.status === 'Deployed' : x.address === null && x.status === 'Not deployed'));
    expect(on(['BuybackExecutor', 'BurnVerifier', 'OmegaV3BuybackAdapter'], ECONOMICS_LIVE.buyback)).toBe(true);
    expect(on(['HoodLockEligibilityAdapter'], ECONOMICS_LIVE.rewards)).toBe(true);
    expect(r.find((x) => x.name === 'hoodlockLocker')?.address).toBe('0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f');
  });
});

describe('privacy', () => {
  it('inspects a note backup without returning secrets', () => {
    const notes = [
      { v: 0, chainId: '31337', pool: '0x' + 'a'.repeat(40), asset: '0x' + '0'.repeat(40), value: '1000', nullifier: 'SECRET_NULLIFIER_123', secret: 'SECRET_456', status: 'finalized' },
      { v: 0, chainId: '31337', pool: '0x' + 'a'.repeat(40), asset: '0x' + '0'.repeat(40), value: '500', status: 'spent' },
      { v: 9 },
    ];
    const r = inspectBackup(JSON.stringify(notes));
    expect(r.kind).toBe('plaintext_notes');
    if (r.kind !== 'plaintext_notes') return;
    expect(r).toMatchObject({ count: 2, invalid: 1, secretsPresent: true, byStatus: { finalized: 1, spent: 1 } });
    expect(r.groups[0]!.unspentRaw).toBe(1000n);
    expect(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/SECRET_/);
    expect(inspectBackup('x'.repeat(10)).kind).toBe('unrecognized');
    expect(inspectBackup('QUJD'.repeat(20)).kind).toBe('encrypted');
  });

  it('visibility table never claims hidden amounts; 0xbow gates are all open', () => {
    expect(VISIBILITY.find((v) => v.field === 'Asset and amount')!.withdraw).toBe('public');
    expect(OXBOW_GATES).toHaveLength(7);
    expect(OXBOW_GATES.every((g) => g.state === 'open')).toBe(true);
  });
});

describe('diagnostics', () => {
  it('redacts addresses, secrets and long blobs', () => {
    const acct = '0x1234567890abcdef1234567890abcdef12345678';
    const d = buildDiagnostics({
      appVersion: '0.1.0',
      now: 0,
      settings: { ...DEFAULT_SETTINGS, watched: acct },
      wallet: { wallets: [], conflicts: [], selected: null, status: 'connected', chainId: 4663, account: acct, epoch: 3, error: null, lastInvalidation: null },
      jobs: [],
      freshness: [{ key: 'wallet:x', status: 'success', source: 'rpc', error: `seed 0x${'ab'.repeat(80)}` }],
      deviceKeyCount: 1,
      vaultCount: 0,
      userAgent: 'test',
    });
    const t = diagnosticsText(d);
    expect(t).not.toContain(acct);
    expect(t).toContain('0x1234…5678');
    expect(t).not.toMatch(/ab{0}(ab){64}/);
    expect(t).toMatch(/Key containers are never included/);
  });
});

describe('overview holdings', () => {
  const h = (p: Partial<Holding>): Holding => ({ bucket: 'wallet', sourceId: '0x' + '1'.repeat(40), assetId: '4663:native', raw: 5n, decimals: 18, observedAt: { at: 0, provider: 'p' }, ...p });
  it('keeps wallet and vault separate and refuses double counting', () => {
    const ok = summarizeHoldings([h({}), vaultHolding(31337, ('0x' + '2'.repeat(40)) as `0x${string}`, 7n, 1n, 'local')]);
    expect(ok.error).toBeNull();
    expect(ok.totals.map((t) => [t.assetId, t.owned])).toEqual([['4663:native', 5n], ['31337:native', 7n]]);
    const bad = summarizeHoldings([h({}), h({ bucket: 'vault', assetId: '4663:0x' + 'f'.repeat(40) })]);
    expect(bad.error).toMatch(/appears in both/);
    const lia = summarizeHoldings([h({}), h({ bucket: 'reward_liability', sourceId: 'distributor', raw: 3n })]);
    expect(lia.totals[0]).toMatchObject({ owned: 5n, rewardLiability: 3n });
  });
});

describe('liquidity and rewards definitions', () => {
  it('range status', () => {
    expect(rangeStatus(0n, 5, 0, 10)).toBe('closed');
    expect(rangeStatus(1n, 5, 0, 10)).toBe('in_range');
    expect(rangeStatus(1n, 10, 0, 10)).toBe('out_of_range');
    expect(rangeStatus(1n, null, 0, 10)).toBe('unknown');
    expect(PROTECTED_DEFINITION.join(' ')).toMatch(/does not protect you from .*impermanent loss/);
  });
  it('no lock is eligible while $OMEGA has not launched; only the official address counts after', () => {
    const other = ('0x' + '1'.repeat(40)) as `0x${string}`;
    const omega = ('0x' + '2'.repeat(40)) as `0x${string}`; // synthetic
    expect(eligibilityReason(other, null)).toMatch(/not launched yet.*Pons/);
    expect(eligibilityReason(omega, omega)).toMatch(/official \$OMEGA/);
    expect(eligibilityReason(other, omega)).toMatch(/^No: only locked \$OMEGA/);
    expect(ELIGIBILITY_RULES.join(' ')).not.toMatch(/\d+(\.\d+)?\s*%\s*(APR|APY)/);
  });
});

describe('saltedDigest (create-vault passphrase reuse check)', () => {
  it('matches only the same passphrase under the same salt', async () => {
    const { saltedDigest } = await import('./vault.ts');
    const s1 = new Uint8Array(16).fill(1);
    const s2 = new Uint8Array(16).fill(2);
    const a = await saltedDigest(s1, 'device passphrase 1');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await saltedDigest(s1, 'device passphrase 1')).toBe(a);
    expect(await saltedDigest(s1, 'recovery passphrase long one')).not.toBe(a);
    expect(await saltedDigest(s2, 'device passphrase 1')).not.toBe(a);
  });
});
