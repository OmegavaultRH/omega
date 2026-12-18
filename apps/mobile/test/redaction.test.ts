import { describe, expect, it } from 'vitest';
import { createJob } from '@omega/domain';
import { buildDiagnostics, diagnosticsText, HIDDEN_AMOUNT, notificationText, scanForSecrets, viewJob } from '../src/lib/redaction';

const A = '0x52908400098527886E0F7030069857D2E4169EE7';
const job = createJob({ id: 'job-12345678', idempotencyKey: 'idem-0123456789abcdef', kind: 'vault_deposit', material: { chainId: 4663, from: A, to: A, assetId: 'eip155:4663/native', amountRaw: '500000000000000000' }, now: 1 });

describe('redaction', () => {
  it('activity is redacted by default', () => {
    const v = viewJob(job, { reveal: false, formatAmount: () => '0.5 ETH' });
    expect(v.amount).toBe(HIDDEN_AMOUNT);
    expect(v.counterparty).toBe('0x5290…9EE7');
    expect(viewJob(job, { reveal: true, formatAmount: () => '0.5 ETH' }).amount).toBe('0.5 ETH');
  });
  it('notifications carry no amounts or addresses by default', () => {
    const n = notificationText(job);
    expect(`${n.title} ${n.body}`).not.toMatch(/0x|ETH|\d/);
  });
  it('diagnostics mask addresses and contain no secrets', () => {
    const d = buildDiagnostics(
      {
        appVersion: '0.1.0', buildNumber: '1', platform: 'ios', osVersion: '19', runtime: 'hermes', mode: 'watch', watchedAddress: A,
        vault: { hasDeviceKey: true, deviceKeyHash: `0x${'ab'.repeat(32)}`, recoveryKitCreated: true, backupVerified: false, enrolledDevices: 1 },
        prefs: { passphrase: 'hunter2hunter2', motion: true }, jobs: [job],
        lastErrors: [`failed for ${A} with key 0x${'f'.repeat(130)}`, 'abandon ability able about above absent absorb abstract absurd abuse access accident'],
        secureStorage: 'keychain', biometrics: 'available',
      },
      0,
    );
    const text = diagnosticsText(d);
    expect(text).not.toContain(A);
    expect(text).not.toContain('hunter2');
    expect(text).not.toMatch(/f{64}/);
    expect(text).not.toContain('abandon ability');
    expect(scanForSecrets(text)).toEqual([]);
  });
  it('secret scanner catches leaks', () => {
    expect(scanForSecrets(`k=0x${'a'.repeat(64)}`)).toContain('32-byte hex value');
    expect(scanForSecrets(A)).toContain('unmasked address');
    expect(scanForSecrets('omega-pair:v1?c=4663')).toContain('pairing session data');
  });
});
