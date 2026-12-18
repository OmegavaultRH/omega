/**
 * Red team round 4 (2026-12): official test vectors that were missing.
 *
 * - NIST ACVP ML-DSA-65 keyGen (25 cases): the containers store only the 32-byte seed and re-derive the key on every
 *   unlock, so a keygen that drifted from FIPS 204 (library update) would silently change every device and recovery
 *   key. These pin seed -> (pk, sk) to the standard.
 * - NIST ACVP ML-DSA-65 sigGen, external interface, pure (15 deterministic + 15 hedged with the given rnd), with
 *   contexts: the exact interface the vault uses (pure ML-DSA with ctx "OMEGA/PQVAULT/v1").
 * - The KDF and AEAD primitives under the key containers and the wallets: Argon2id (RFC 9106 §5.3), scrypt (RFC 7914
 *   §12), HChaCha20 and XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha-03 §2.2.1, A.3.1), AES-256-GCM (GCM spec test
 *   case 14) plus a cross-check of @noble/ciphers gcm against node:crypto.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCipheriv, createHash, randomBytes as nodeRandom } from 'node:crypto';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { scrypt } from '@noble/hashes/scrypt.js';
import { hchacha, xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { gcm } from '@noble/ciphers/aes.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { deviceKeyHash, mldsaKeygen, mldsaSign, mldsaVerify } from './mldsa.ts';
import { keyHashOfSeed } from './container.ts';

const vec = (name: string) => JSON.parse(readFileSync(new URL(`../test-vectors/${name}`, import.meta.url), 'utf8'));
const h = (s: string) => hexToBytes(s.replace(/^0x/, ''));
const enc = new TextEncoder();

describe('NIST ACVP ML-DSA-65 keyGen (FIPS 204)', () => {
  const kv = vec('acvp-mldsa65-keygen.json');
  it('is the official file subset', () => {
    expect(kv.source).toContain('usnistgov/ACVP-Server');
    expect(kv.tests).toHaveLength(25);
  });
  for (const t of kv.tests as { tcId: number; seed: string; pk: string; skSha256: string }[]) {
    it(`tcId ${t.tcId}: seed -> pk, sk`, () => {
      const { publicKey, secretKey } = mldsaKeygen(h(t.seed));
      expect(bytesToHex(publicKey).toUpperCase()).toBe(t.pk.toUpperCase());
      expect(createHash('sha256').update(secretKey).digest('hex')).toBe(t.skSha256);
      // the container's key hash is derived the same way
      expect(keyHashOfSeed(h(t.seed))).toBe(deviceKeyHash(h(t.pk)));
    });
  }
});

describe('NIST ACVP ML-DSA-65 sigGen, external / pure, with context', () => {
  const sv = vec('acvp-mldsa65-siggen-external-pure.json');
  it('is the official file subset (deterministic + hedged groups)', () => {
    expect(sv.source).toContain('usnistgov/ACVP-Server');
    expect(sv.groups.map((g: { deterministic: boolean }) => g.deterministic).sort()).toEqual([false, true]);
  });
  for (const g of sv.groups as { tgId: number; deterministic: boolean; tests: { tcId: number; message: string; pk: string; sk: string; context: string; signature: string; rnd?: string }[] }[]) {
    for (const t of g.tests) {
      it(`group ${g.tgId} (${g.deterministic ? 'deterministic' : 'hedged'}) tcId ${t.tcId}`, () => {
        const sk = h(t.sk);
        const msg = h(t.message);
        const ctx = h(t.context);
        const sig = g.deterministic
          ? mldsaSign(sk, msg, { context: ctx, deterministic: true })
          : ml_dsa65.sign(msg, sk, { context: ctx, extraEntropy: h(t.rnd!) });
        expect(bytesToHex(sig).toUpperCase()).toBe(t.signature.toUpperCase());
        expect(mldsaVerify(h(t.pk), msg, sig, ctx)).toBe(true);
        // context is bound: the same signature under another context fails
        expect(mldsaVerify(h(t.pk), msg, sig, enc.encode('OMEGA/PQVAULT/v1'))).toBe(ctx.length === 16 && bytesToHex(ctx) === '4f4d4547412f50515641554c542f7631');
      });
    }
  }
});

describe('KDF and AEAD primitives under the containers and wallets', () => {
  it('Argon2id, RFC 9106 §5.3', () => {
    const out = argon2id(new Uint8Array(32).fill(1), new Uint8Array(16).fill(2), {
      t: 3,
      m: 32,
      p: 4,
      dkLen: 32,
      key: new Uint8Array(8).fill(3),
      personalization: new Uint8Array(12).fill(4),
    });
    expect(bytesToHex(out)).toBe('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
  });

  it('scrypt, RFC 7914 §12 (N=1024, r=8, p=16)', () => {
    const out = scrypt(enc.encode('password'), enc.encode('NaCl'), { N: 1024, r: 8, p: 16, dkLen: 64 });
    expect(bytesToHex(out)).toBe(
      'fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640',
    );
  });

  it('HChaCha20, draft-irtf-cfrg-xchacha-03 §2.2.1', () => {
    const key = h('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const nonce = h('000000090000004a0000000031415927');
    const out = new Uint32Array(8);
    const k32 = new Uint32Array(key.buffer.slice(0));
    const n32 = new Uint32Array(nonce.buffer.slice(0));
    hchacha(new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]), k32, n32, out);
    expect(bytesToHex(new Uint8Array(out.buffer))).toBe('82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc');
  });

  it('XChaCha20-Poly1305, draft-irtf-cfrg-xchacha-03 A.3.1', () => {
    const key = h('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
    const nonce = h('404142434445464748494a4b4c4d4e4f5051525354555657');
    const aad = h('50515253c0c1c2c3c4c5c6c7');
    const pt = enc.encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
    const out = xchacha20poly1305(key, nonce, aad).encrypt(pt);
    expect(bytesToHex(out)).toBe(
      'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e' +
        'c0875924c1c7987947deafd8780acf49',
    );
    expect(bytesToHex(xchacha20poly1305(key, nonce, aad).decrypt(out))).toBe(bytesToHex(pt));
  });

  it('AES-256-GCM: GCM spec test case 14, and noble gcm == node:crypto on random inputs', () => {
    const z = gcm(new Uint8Array(32), new Uint8Array(12)).encrypt(new Uint8Array(16));
    expect(bytesToHex(z)).toBe('cea7403d4d606b6e074ec5d3baf39d18' + 'd0d1c8a799996bf0265b98b5d48ab919');
    for (let i = 0; i < 32; i++) {
      const key = nodeRandom(32);
      const iv = nodeRandom(12);
      const aad = nodeRandom(i);
      const pt = nodeRandom(i * 7);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(aad);
      const ref = Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
      expect(bytesToHex(gcm(key, iv, aad).encrypt(pt))).toBe(ref.toString('hex'));
    }
  });
});
