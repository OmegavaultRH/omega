/**
 * key-lifecycle §9 "KDF params below minimum → refuse": openContainer refuses below-policy containers before running
 * the KDF; upgradeContainer is the re-encrypt path and can only produce policy-compliant containers.
 */
import { describe, expect, it } from 'vitest';
import {
  ContainerError, DEVICE_KDF_OWASP_FLOOR, ROLE_DEVICE, ROLE_RECOVERY, WEAK_KDF_MESSAGE, kdfMeetsPolicy, needsMigration, openContainer,
  parseContainerHeader, rewrapContainer, sealContainer, upgradeContainer,
} from './container.ts';
import { createRecoveryKit, verifyRecoveryKit } from './backup.ts';

const seed = new Uint8Array(32).fill(7);
const VAULT = '0x1000000000000000000000000000000000000001' as const;
const OLD = { kind: 'argon2id' as const, mKiB: 4096, t: 1, p: 1 }; // an "old" weak setting

describe('openContainer refuses below-policy KDF settings', () => {
  const weak = sealContainer({ seed, passphrase: 'old device pass', role: ROLE_DEVICE, chainId: 4663, vault: VAULT, kdf: OLD, allowWeakKdf: true });

  it('refuses with weak_params and a message that names the re-encrypt path, even with the right passphrase', () => {
    let err: unknown;
    try {
      openContainer(weak, 'old device pass');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContainerError);
    expect((err as ContainerError).code).toBe('weak_params');
    expect((err as ContainerError).message).toBe(WEAK_KDF_MESSAGE);
    expect(WEAK_KDF_MESSAGE).toMatch(/upgradeContainer/);
  });

  it('refuses before any key derivation work (a 1 GiB, t=1 header would take seconds to derive)', () => {
    const costly = weak.slice();
    costly.set([0x00, 0x10, 0x00, 0x00], 8); // m = 1 GiB (within the parse bounds), t stays 1: below policy
    const t0 = performance.now();
    expect(() => openContainer(costly, 'anything')).toThrow(/below the minimum/);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it('rewrap that keeps the weak parameters is refused; rewrap that raises them is the re-encrypt path', () => {
    expect(() => rewrapContainer(weak, 'old device pass', {})).toThrow(/below the minimum/);
    const up = rewrapContainer(weak, 'old device pass', { kdf: DEVICE_KDF_OWASP_FLOOR });
    expect(parseContainerHeader(up).kdf).toEqual(DEVICE_KDF_OWASP_FLOOR);
    expect(openContainer(up, 'old device pass').seed).toEqual(seed);
  });

  it('upgradeContainer keeps role, chain, vault and key; result opens normally and needs no migration for KDF', () => {
    const { container, upgraded } = upgradeContainer(weak, 'old device pass', { kdf: DEVICE_KDF_OWASP_FLOOR });
    expect(upgraded).toBe(true);
    const h0 = parseContainerHeader(weak);
    const h1 = parseContainerHeader(container);
    expect([h1.role, h1.chainId, h1.vault, h1.keyHash]).toEqual([h0.role, h0.chainId, h0.vault, h0.keyHash]);
    expect(kdfMeetsPolicy(h1.role, h1.kdf)).toBe(true);
    expect(needsMigration(container).reasons).not.toContain('KDF parameters below current policy');
    expect(openContainer(container, 'old device pass', { role: ROLE_DEVICE, vault: VAULT, keyHash: h0.keyHash }).seed).toEqual(seed);
    expect(() => upgradeContainer(weak, 'wrong pass', { kdf: DEVICE_KDF_OWASP_FLOOR })).toThrow(/wrong passphrase|corrupted/);
  });

  it('upgradeContainer never targets weak parameters and leaves compliant containers alone', () => {
    expect(() => upgradeContainer(weak, 'old device pass', { kdf: OLD })).toThrow(/below the minimum/);
    const ok = sealContainer({ seed, passphrase: 'strong device pass', role: ROLE_DEVICE, chainId: 4663, kdf: DEVICE_KDF_OWASP_FLOOR });
    expect(upgradeContainer(ok, 'strong device pass')).toEqual({ container: ok, upgraded: false });
  });

  it('recovery kits: verification (no key use) still works and reports belowPolicy; opening for use refuses', () => {
    const kit = createRecoveryKit({ passphrase: 'a long recovery passphrase', chainId: 4663, kdf: OLD, allowWeakKdf: true });
    expect(verifyRecoveryKit(kit.container, 'a long recovery passphrase', kit.recoveryKeyHash)).toEqual({ ok: true, belowPolicy: true });
    expect(() => openContainer(kit.container, 'a long recovery passphrase', { role: ROLE_RECOVERY })).toThrow(ContainerError);
  });
});
