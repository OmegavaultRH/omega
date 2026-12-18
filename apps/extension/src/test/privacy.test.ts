import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { stealthKeysFromSecrets, viewerOf } from '@omega/crypto';
import { formatReceiveCode, parseReceiveCode as sdkParse } from '../../../../packages/sdk/src/shielded.ts';
import { formatScanKey } from '../../../../packages/sdk/src/scanKey.ts';
import { parsePrivateDestination, parseReceiveCode, parseScanKey, stealthJobs, webPrivacyUrl, webSendUrl } from '../ui/lib/privacy.ts';

// Synthetic values only.
const POOL = '0x00000000000000000000000000000000000a0011';
const code = formatReceiveCode({ chainId: 4663, pool: POOL, precommitment: 123456789n, exitCommitment: `0x${'ab'.repeat(32)}` });
const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(5), new Uint8Array(32).fill(6));

describe('extension private payments', () => {
  it('receive-code parser mirrors the SDK and refuses what it refuses', () => {
    expect(parseReceiveCode(code)).toEqual(sdkParse(code));
    for (const bad of [code.replace('rc2', 'rc1'), code.slice(0, -1), code.replace(/:[0-9a-f]{64}$/, `:${'0'.repeat(64)}`), `omega-rc2:4663:${POOL}:${'f'.repeat(64)}:${'ab'.repeat(32)}`]) {
      expect(() => parseReceiveCode(bad)).toThrow();
      expect(() => sdkParse(bad)).toThrow();
    }
  });
  it('classifies destinations and reports problems instead of fixing them', () => {
    expect(parsePrivateDestination(code, 4663)).toMatchObject({ kind: 'receive_code', problems: [] });
    expect((parsePrivateDestination(code, 31337) as { problems: string[] }).problems[0]).toMatch(/chain 4663/);
    expect(parsePrivateDestination(`st:eth:${keys.stealthMetaAddress}`, 4663)).toMatchObject({ kind: 'stealth_meta', problems: [] });
    expect((parsePrivateDestination(`st:eth:${keys.stealthMetaAddress}`, 31337) as { problems: string[] }).problems[0]).toMatch(/No ERC-5564 announcer/);
    expect(parsePrivateDestination(POOL, 4663)).toMatchObject({ kind: 'registrant' });
    expect(parsePrivateDestination('omega-rc1:4663:x', 4663)).toMatchObject({ kind: 'invalid' });
    expect(parsePrivateDestination('hello', 4663)).toMatchObject({ kind: 'invalid' });
    expect(parsePrivateDestination('x'.repeat(500), 4663)).toMatchObject({ kind: 'invalid' });
  });
  it('hands receive codes to the web app in the fragment only', () => {
    const u = webSendUrl('http://127.0.0.1:4317/anything?q=1', code);
    expect(u.startsWith('http://127.0.0.1:4317/privacy#send=')).toBe(true);
    expect(new URL(u).search).toBe('');
    expect(decodeURIComponent(u.split('#send=')[1]!)).toBe(code);
    expect(webPrivacyUrl('http://127.0.0.1:4317', 'receive')).toBe('http://127.0.0.1:4317/privacy#tab=receive');
  });
  it('scanning key parser mirrors the SDK format (view-only)', () => {
    const v = parseScanKey(formatScanKey(viewerOf(keys)));
    expect(Buffer.from(v.viewingKey).equals(Buffer.from(keys.viewingKey))).toBe(true);
    expect(() => parseScanKey(`omega-sk1:0x${'00'.repeat(32)}:0x02${'11'.repeat(32)}`)).toThrow();
  });
  it('a stealth payment is two reviewed jobs: transfer to the stealth address, then the announcement', () => {
    const p = { stealthAddress: '0x00000000000000000000000000000000000b0b0b' as const, transferTx: { chainId: 4663, to: '0x00000000000000000000000000000000000b0b0b' as const, data: '0x' as const, value: 5n }, announceTx: { chainId: 4663, to: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const, data: '0x5b3d1a6c' as const, value: 0n } };
    let n = 0;
    const [t, a] = stealthJobs('0x0bd7d308f8e1639fab988df18a8011f41eacad73', p, 5n, '0.000000000000000005', (k) => `${k}_${'0'.repeat(14)}${n++}`);
    expect(t!.tx).toEqual({ to: '0x00000000000000000000000000000000000b0B0b', data: '0x', value: '5', chainId: 4663 });
    expect(t!.material.recipient).toBe('0x00000000000000000000000000000000000b0B0b');
    expect(a!.material.calldataHash).toBe(keccak256('0x5b3d1a6c'));
    expect(a!.tx.value).toBe('0');
    expect(t!.idempotencyKey).not.toBe(a!.idempotencyKey);
    expect(JSON.stringify([t, a])).not.toMatch(/anonymous|untraceable|invisible/i);
    expect(t!.display.feeOmega).toBe('None');
  });

  it('through the Omega send contract: one job, Omega fee and delivered amount on the review', () => {
    const ROUTER = '0x00000000000000000000000000000000000fee01' as const; // synthetic
    const p = {
      stealthAddress: '0x00000000000000000000000000000000000b0b0b' as const,
      transferTx: { chainId: 4663, to: '0x00000000000000000000000000000000000b0b0b' as const, data: '0x' as const, value: 10_000n },
      announceTx: { chainId: 4663, to: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const, data: '0x5b3d1a6c' as const, value: 0n },
      viaOmega: { sendTx: { chainId: 4663, to: ROUTER, data: '0xabcdef01' as const, value: 10_000n }, fee: 10n, delivered: 9_990n, bps: 10 },
    };
    const jobs = stealthJobs('0x0bd7d308f8e1639fab988df18a8011f41eacad73', p, 10_000n, '10000 wei', (k) => `${k}_00000000000000`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.tx.to.toLowerCase()).toBe(ROUTER);
    expect(jobs[0]!.display.feeOmega).toBe('0.10% (10 wei ETH)');
    expect(jobs[0]!.material.recipient).toBe('0x00000000000000000000000000000000000b0B0b');
  });
});
