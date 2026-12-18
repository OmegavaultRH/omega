import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { MLDSA65, deviceKeyHash, mldsaKeygen, mldsaSign, mldsaVerify, OMEGA_VAULT_CONTEXT, signVaultDigest, verifyVaultDigest } from './mldsa.ts';
import { constantTimeEqual, randomBelow, randomBytes, randomHex } from './random.ts';

const vec = (name: string) => JSON.parse(readFileSync(new URL(`../test-vectors/${name}`, import.meta.url), 'utf8'));
const h = (s: string) => hexToBytes(s.replace(/^0x/, ''));

describe('CSPRNG', () => {
  it('returns distinct bytes and handles > 64 KiB', () => {
    expect(randomBytes(32)).not.toEqual(randomBytes(32));
    expect(randomBytes(70_000).length).toBe(70_000);
    expect(randomHex(4)).toMatch(/^0x[0-9a-f]{8}$/);
    for (let i = 0; i < 200; i++) expect(randomBelow(7n) < 7n).toBe(true);
    expect(() => randomBytes(-1)).toThrow();
  });
  it('constant-time compare', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

describe('ML-DSA-65: NIST ACVP sigVer (FIPS 204, external/pure, ML-DSA-65 group)', () => {
  const acvp = vec('acvp-mldsa65-sigver-external-pure.json');
  it('provenance recorded', () => {
    expect(acvp.source).toContain('usnistgov/ACVP-Server');
    expect(acvp.tests.length).toBeGreaterThanOrEqual(15);
  });
  for (const t of acvp.tests as { tcId: number; testPassed: boolean; reason: string; pk: string; message: string; context: string; signature: string }[]) {
    it(`tcId ${t.tcId}: ${t.testPassed ? 'valid' : t.reason}`, () => {
      expect(mldsaVerify(h(t.pk), h(t.message), h(t.signature), h(t.context))).toBe(t.testPassed);
    });
  }
});

describe('ML-DSA-65: cross-implementation vectors (noble-generated, verified by fips204 in contracts/stylus)', () => {
  const nv = vec('noble-mldsa65.json');
  it('deterministic keygen from seed reproduces public keys, and deterministic signatures are byte-identical', () => {
    for (const [i, k] of (nv.keys as { seed: string; pk: string; msg: string; detSig: string }[]).entries()) {
      // seeds are sha256("OMEGA-mldsa65-TEST-ONLY-seed-i")
      expect(k.seed).toBe(createHash('sha256').update(`OMEGA-mldsa65-TEST-ONLY-seed-${i}`).digest('hex'));
      const kp = mldsaKeygen(h(k.seed));
      expect(Buffer.from(kp.publicKey).toString('hex')).toBe(k.pk);
      const sig = mldsaSign(kp.secretKey, h(k.msg), { context: OMEGA_VAULT_CONTEXT, deterministic: true });
      expect(Buffer.from(sig).toString('hex')).toBe(k.detSig);
    }
  });
  for (const v of nv.vectors as { id: string; expected: boolean; pk: string; msg: string; sig: string; ctx: string }[]) {
    it(v.id, () => {
      // neg-msg-too-long is a Stylus-verifier input cap (1024 B), not an ML-DSA failure; our verifier has no cap.
      const expected = v.id === 'neg-msg-too-long' ? true : v.expected;
      expect(mldsaVerify(h(v.pk), h(v.msg), h(v.sig), h(v.ctx))).toBe(expected);
    });
  }
});

describe('ML-DSA-65 wrapper', () => {
  const kp = mldsaKeygen();
  const msg = new Uint8Array(32).fill(7);
  it('sizes', () => {
    expect(kp.publicKey.length).toBe(MLDSA65.publicKeyBytes);
    expect(kp.secretKey.length).toBe(MLDSA65.secretKeyBytes);
    expect(ml_dsa65.lengths.signature).toBe(MLDSA65.signatureBytes);
  });
  it('round trip, hedged signatures differ, deterministic signatures repeat', () => {
    const s1 = mldsaSign(kp.secretKey, msg);
    const s2 = mldsaSign(kp.secretKey, msg);
    expect(s1).not.toEqual(s2);
    expect(mldsaVerify(kp.publicKey, msg, s1)).toBe(true);
    expect(mldsaSign(kp.secretKey, msg, { deterministic: true })).toEqual(mldsaSign(kp.secretKey, msg, { deterministic: true }));
  });
  it('negative: wrong key, message, context, bit flips', () => {
    const sig = signVaultDigest(kp.secretKey, msg);
    expect(verifyVaultDigest(kp.publicKey, msg, sig)).toBe(true);
    expect(mldsaVerify(kp.publicKey, msg, sig)).toBe(false); // empty ctx ≠ vault ctx
    expect(verifyVaultDigest(mldsaKeygen().publicKey, msg, sig)).toBe(false);
    expect(verifyVaultDigest(kp.publicKey, new Uint8Array(32).fill(8), sig)).toBe(false);
    for (const i of [0, 100, 3308]) {
      const bad = sig.slice();
      bad[i]! ^= 1;
      expect(verifyVaultDigest(kp.publicKey, msg, bad)).toBe(false);
    }
  });
  it('malformed lengths return false / throw clearly', () => {
    const sig = signVaultDigest(kp.secretKey, msg);
    expect(mldsaVerify(kp.publicKey.slice(1), msg, sig, OMEGA_VAULT_CONTEXT)).toBe(false);
    expect(mldsaVerify(kp.publicKey, msg, sig.slice(1), OMEGA_VAULT_CONTEXT)).toBe(false);
    expect(mldsaVerify(kp.publicKey, msg, new Uint8Array([...sig, 0]), OMEGA_VAULT_CONTEXT)).toBe(false);
    expect(mldsaVerify(kp.publicKey, msg, new Uint8Array(MLDSA65.signatureBytes), OMEGA_VAULT_CONTEXT)).toBe(false);
    expect(mldsaVerify(kp.publicKey, msg, sig, new Uint8Array(256))).toBe(false);
    expect(verifyVaultDigest(kp.publicKey, new Uint8Array(31), sig)).toBe(false);
    expect(() => signVaultDigest(kp.secretKey, new Uint8Array(33))).toThrow();
    expect(() => mldsaKeygen(new Uint8Array(31))).toThrow();
    expect(() => mldsaSign(kp.secretKey.slice(1), msg)).toThrow();
    expect(() => deviceKeyHash(new Uint8Array(10))).toThrow();
  });
});
