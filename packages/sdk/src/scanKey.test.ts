import { describe, expect, it } from 'vitest';
import { bytesToHex } from 'viem';
import { checkStealthAddress, generateStealthAddress, stealthKeysFromSecrets, viewerOf } from '@omega/crypto';
import { formatScanKey, parseScanKey } from './scanKey.ts';

describe('omega-sk1 scanning key', () => {
  const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(0x11), new Uint8Array(32).fill(0x22));
  it('round-trips and still finds payments (view only: no spending key inside)', () => {
    const s = formatScanKey(viewerOf(keys));
    expect(s).toMatch(/^omega-sk1:0x[0-9a-f]{64}:0x0[23][0-9a-f]{64}$/);
    expect(s).not.toContain(bytesToHex(keys.spendingKey).slice(2));
    const v = parseScanKey(s);
    const g = generateStealthAddress(keys.stealthMetaAddress);
    expect(checkStealthAddress({ schemeId: 1n, stealthAddress: g.stealthAddress, ephemeralPubKey: g.ephemeralPublicKey, metadata: `0x${g.viewTag.toString(16).padStart(2, '0')}` }, v)).toBe(true);
  });
  it('refuses malformed, zero or out-of-range keys and off-curve points', () => {
    const good = formatScanKey(viewerOf(keys));
    for (const bad of ['', 'omega-sk0:' + good.slice(10), good.toUpperCase(), `omega-sk1:0x${'00'.repeat(32)}:${good.split(':')[2]}`, `omega-sk1:0x${'ff'.repeat(32)}:${good.split(':')[2]}`, `omega-sk1:${good.split(':')[1]}:0x02${'00'.repeat(32)}`]) expect(() => parseScanKey(bad)).toThrow();
  });
});
