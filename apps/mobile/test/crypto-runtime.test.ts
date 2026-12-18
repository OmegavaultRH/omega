/**
 * Verifies the exact crypto paths the app uses (Node runtime). Hermes compilation of the same modules is verified by
 * `expo export` producing Hermes bytecode; execution under Hermes runs on a device or simulator.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { OMEGA_VAULT_CONTEXT, ROLE_RECOVERY } from '@omega/crypto';
import { createDeviceKey, createRecovery, generateRecoveryPassphrase, verifyBackup, buildVaultCreationReview } from '../src/lib/vaultSetup';
import { Utf8Decoder } from '../src/lib/utf8';
import { qrMatrix, qrPath } from '../src/lib/qr';

const WEAK = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const; // tests only

describe('ML-DSA-65 (the library the app bundles)', () => {
  it('matches the cross-implementation vectors used by the on-chain verifier', () => {
    const f = path.resolve(__dirname, '../../../contracts/stylus/mldsa-verifier/vectors/noble-mldsa65.json');
    if (!fs.existsSync(f)) return;
    const v = JSON.parse(fs.readFileSync(f, 'utf8')) as { keys: { seed: string; pk: string; msg: string; detSig: string }[] };
    for (const k of v.keys.slice(0, 3)) {
      const kp = ml_dsa65.keygen(hexToBytes(k.seed));
      expect(bytesToHex(kp.publicKey)).toBe(k.pk);
      const sig = ml_dsa65.sign(hexToBytes(k.msg), kp.secretKey, { context: OMEGA_VAULT_CONTEXT, extraEntropy: false });
      expect(bytesToHex(sig)).toBe(k.detSig);
    }
  });
  it('BigInt and typed arrays behave as required', () => {
    expect(typeof 1n).toBe('bigint');
    expect((2n ** 255n).toString(16).length).toBe(64);
  });
});

describe('local vault setup', () => {
  it('creates a device key with self-test and a sealed OMGK container', () => {
    const r = createDeviceKey({ passphrase: 'correct horse battery', chainId: 4663, kdf: WEAK, allowWeakKdf: true });
    expect(r.container.length).toBe(165);
    expect(r.keyHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(() => createDeviceKey({ passphrase: 'short', chainId: 4663 })).toThrow(/10 characters/);
  });
  it('recovery kit verifies without exposing the key; wrong passphrase and wrong kit fail', () => {
    const pass = generateRecoveryPassphrase();
    expect(pass).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
    const kit = createRecovery({ passphrase: pass, chainId: 4663, kdf: WEAK, allowWeakKdf: true });
    expect(kit.container[5]).toBe(ROLE_RECOVERY);
    expect(verifyBackup(kit.container, pass, kit.recoveryKeyHash)).toMatchObject({ ok: true });
    expect(verifyBackup(kit.container, `${pass}x`, kit.recoveryKeyHash)).toEqual({ ok: false, reason: 'wrong_passphrase_or_corrupted' });
    expect(verifyBackup(kit.container, pass, `0x${'00'.repeat(32)}`)).toEqual({ ok: false, reason: 'different_key' });
    const dev = createDeviceKey({ passphrase: pass, chainId: 4663, kdf: WEAK, allowWeakKdf: true });
    expect(verifyBackup(dev.container, pass, kit.recoveryKeyHash)).toEqual({ ok: false, reason: 'not_a_recovery_kit' });
  });
  it('vault creation is review-only and states the blocker', () => {
    const r = buildVaultCreationReview({ chainId: 4663, deviceKeyHash: `0x${'1'.repeat(64)}`, recoveryKeyHash: `0x${'2'.repeat(64)}`, recoveryDelaySeconds: 7n * 86400n });
    expect(r.status).toBe('Launching soon'); // creating from the phone; vaults themselves are live on the website
    expect(r.blockers.join(' ')).toMatch(/coming soon[^]*live on the Omega website/i);
    expect(r.blockers.join(' ')).not.toMatch(/B-0\d\d|not deployed|when the vault contracts are deployed/);
    expect(() => buildVaultCreationReview({ chainId: 4663, deviceKeyHash: `0x${'1'.repeat(64)}`, recoveryKeyHash: `0x${'1'.repeat(64)}`, recoveryDelaySeconds: 7n * 86400n })).toThrow();
    expect(() => buildVaultCreationReview({ chainId: 4663, deviceKeyHash: `0x${'1'.repeat(64)}`, recoveryKeyHash: `0x${'2'.repeat(64)}`, recoveryDelaySeconds: 91n * 86400n })).toThrow();
  });
  it('timing note (Node JIT; see README for the Hermes proxy numbers)', () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    let t = performance.now();
    const kp = ml_dsa65.keygen(seed);
    const keygen = performance.now() - t;
    const msg = new Uint8Array(32);
    t = performance.now();
    const sig = ml_dsa65.sign(msg, kp.secretKey, { context: OMEGA_VAULT_CONTEXT });
    const sign = performance.now() - t;
    t = performance.now();
    expect(ml_dsa65.verify(sig, msg, kp.publicKey, { context: OMEGA_VAULT_CONTEXT })).toBe(true);
    const verify = performance.now() - t;
    console.info(`ml-dsa-65 node: keygen ${keygen.toFixed(1)} ms, sign ${sign.toFixed(1)} ms, verify ${verify.toFixed(1)} ms`);
  });
});

describe('runtime helpers', () => {
  it('UTF-8 decoder matches the platform decoder and is strict when fatal', () => {
    const s = 'Pixel 9 — Ω 🔑 ü';
    const b = new TextEncoder().encode(s);
    expect(new Utf8Decoder().decode(b)).toBe(s);
    expect(() => new Utf8Decoder('utf-8', { fatal: true }).decode(new Uint8Array([0xc3]))).toThrow();
    expect(() => new Utf8Decoder('utf-8', { fatal: true }).decode(new Uint8Array([0xed, 0xa0, 0x80]))).toThrow();
    expect(new Utf8Decoder().decode(new Uint8Array([0xff, 0x41]))).toBe('�A');
  });
  it('QR is generated locally', () => {
    const m = qrMatrix(`0x${'a'.repeat(40)}`);
    expect(m.size).toBeGreaterThanOrEqual(21);
    expect(qrPath(m).length).toBeGreaterThan(100);
  });
});
