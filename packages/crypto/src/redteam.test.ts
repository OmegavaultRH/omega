/**
 * Red-team regression tests for client key handling: OMGK tampering, redact()
 * gaps in diagnostics, pairing SAS grinding and QR frame injection. Test keys come from fixed public seeds.
 */
import { describe, expect, it } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ContainerError, OMGK_TOTAL_LEN, ROLE_DEVICE, ROLE_RECOVERY, openContainer, parseContainerHeader, sealContainer } from './container.ts';
import { verifyRecoveryKit } from './backup.ts';
import { redact, redactString } from './redact.ts';
import {
  FrameAssembler, PairingError, PairingSessionStore, createPairingOffer, createPairingResponse, encodePairingResponse, pairingChallengeHash, pairingFingerprint, pairingSas,
  toResponseFrames, verifyPairingResponse,
} from './pairing.ts';
import { deviceKeyHash } from './mldsa.ts';

const WEAK = { kdf: { kind: 'argon2id' as const, mKiB: 64, t: 1, p: 1 }, allowWeakKdf: true };
const seed = new Uint8Array(32).fill(7);

function withHeader(c: Uint8Array, at: number, bytes: number[]): Uint8Array {
  const t = c.slice();
  t.set(bytes, at);
  return t;
}

describe('RT-K1: OMGK header KDF parameters are bounded before any work is done', () => {
  const c = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, ...WEAK });
  it('a tampered argon2id t = 2^32-1 is refused immediately (no multi-hour KDF run)', () => {
    const t0 = performance.now();
    expect(() => openContainer(withHeader(c, 12, [0xff, 0xff, 0xff, 0xff]), 'pw', { allowBelowPolicy: true })).toThrow(ContainerError);
    expect(performance.now() - t0).toBeLessThan(500);
  });
  it('a tampered argon2id m = 4 GiB is refused before allocation', () => {
    expect(() => openContainer(withHeader(c, 8, [0x00, 0x40, 0x00, 0x00]), 'pw', { allowBelowPolicy: true })).toThrow(/out of range|bad argon2id/);
  });
  it('a tampered scrypt p = 255 at logN 20 is refused', () => {
    const s = withHeader(withHeader(withHeader(c, 7, [0x02]), 8, [0, 0, 0, 20]), 12, [0, 0, 0, 8]);
    expect(() => openContainer(withHeader(s, 16, [255]), 'pw', { allowBelowPolicy: true })).toThrow(/out of range|bad scrypt/);
  });
  it('a malicious "recovery kit" file cannot hang verification', () => {
    const kit = sealContainer({ seed, passphrase: 'a long recovery passphrase', role: ROLE_RECOVERY, chainId: 46630, ...WEAK });
    const evil = withHeader(kit, 12, [0x7f, 0xff, 0xff, 0xff]);
    const t0 = performance.now();
    expect(verifyRecoveryKit(evil, 'a long recovery passphrase', `0x${'00'.repeat(32)}`)).toMatchObject({ ok: false });
    expect(performance.now() - t0).toBeLessThan(500);
  });
  it('a KDF downgrade (weaker params written into the header) never decrypts: header is AEAD data and feeds the KDF', () => {
    const strong = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, kdf: { kind: 'argon2id', mKiB: 128, t: 2, p: 1 }, allowWeakKdf: true });
    expect(() => openContainer(withHeader(strong, 12, [0, 0, 0, 1]), 'pw', { allowBelowPolicy: true })).toThrow(/wrong passphrase|corrupted/);
    expect(() => openContainer(withHeader(strong, 4, [0x00]), 'pw', { allowBelowPolicy: true })).toThrow(/version/); // version downgrade
    expect(parseContainerHeader(strong).kdf).toEqual({ kind: 'argon2id', mKiB: 128, t: 2, p: 1 });
    expect(strong.length).toBe(OMGK_TOTAL_LEN);
  });
});

describe('RT-K2: redact() misses secrets in support exports', () => {
  it('a 32-byte seed / private key as bare hex in free text is removed', () => {
    const seedHex = 'a3'.repeat(32);
    expect(redactString(`unlock failed for seed ${seedHex}`)).not.toContain(seedHex);
    expect(redactString(`pk 0x${'b4'.repeat(32)} leaked`)).not.toContain('b4'.repeat(32));
  });
  it('public 32-byte hashes under hash-named keys survive (tx hashes stay useful in diagnostics)', () => {
    const tx = `0x${'cd'.repeat(32)}`;
    expect(redact({ txHash: tx, keyHash: tx, blockHash: tx })).toEqual({ txHash: tx, keyHash: tx, blockHash: tx });
  });
  it('token-like keys (handoff token, access/refresh tokens, kek) are dropped by name', () => {
    const out = redact({ token: 'f'.repeat(32), accessToken: 'x', refresh_token: 'y', kek: 'z', handoffToken: 'w', entropy: 'e' }) as Record<string, string>;
    for (const v of Object.values(out)) expect(v).toBe('[REDACTED]');
  });
  it('RPC URLs with a path-embedded API key or userinfo are redacted', () => {
    const infura = 'https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef';
    const alchemy = 'https://arb-mainnet.g.alchemy.com/v2/AbCdEf123456GhIjKl789012MnOpQr';
    const basic = 'https://alice:s3cretpass@rpc.example.org/';
    const out = redact({ endpoints: { localRpcUrl: infura, apiBaseUrl: basic }, freshness: [{ error: `request to ${alchemy} failed` }] });
    const text = JSON.stringify(out);
    expect(text).not.toContain('0123456789abcdef0123456789abcdef');
    expect(text).not.toContain('AbCdEf123456GhIjKl789012MnOpQr');
    expect(text).not.toContain('s3cretpass');
    expect(text).toContain('mainnet.infura.io');
    // ordinary URLs are untouched
    expect(redactString('see https://robinhoodchain.blockscout.com/tx/abc and http://127.0.0.1:8545/')).toBe('see https://robinhoodchain.blockscout.com/tx/abc and http://127.0.0.1:8545/');
  });
  it('a 12-word recovery phrase that starts with a capital letter or is numbered is removed', () => {
    const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    expect(redactString(`Backup: ${words[0]!.toUpperCase()}${words.slice(1)}`)).not.toContain('sausage');
    expect(redactString(words.split(' ').map((w, i) => `${i + 1}. ${w}`).join(' '))).not.toContain('sausage');
    expect(redactString(words.split(' ').join(', '))).not.toContain('sausage');
  });
});

describe('RT-K3: pairing SAS can be ground with invisible label characters', () => {
  const now = 1_900_000_000n;
  const offer = createPairingOffer({ chainId: 46630, vault: '0x1000000000000000000000000000000000000001', approverKeyHash: `0x${'11'.repeat(32)}`, nowSeconds: now });
  const b = ml_dsa65.keygen(new Uint8Array(32).fill(1));
  const m = ml_dsa65.keygen(new Uint8Array(32).fill(2)); // MITM key
  const honest = createPairingResponse(offer, b, 'Pixel 8');

  it('labels that render like another label (invisible/format characters, odd spaces) are refused', () => {
    for (const bad of ['Pixel 8⁠', 'Pixel 8͏', 'Pixel 8', 'Pixel 8﻿', 'Pixel 8 ', ' Pixel 8', 'Pixel  8', 'Pixel 8᠎', 'Pixel 8؜', 'Pixel 8 ', 'Pixel 8　', 'Pixel 8️']) {
      expect(() => pairingChallengeHash(offer, honest.keyHash, bad), JSON.stringify(bad)).toThrow(PairingError);
    }
    expect(() => pairingChallengeHash(offer, honest.keyHash, 'Ana’s Pixel 8 · work')).not.toThrow();
    expect(() => pairingChallengeHash(offer, honest.keyHash, 'Téléphone de Zoë')).not.toThrow();
  });

  it('PoC (before fix): ~1e6 label variants suffice to collide a 6-digit SAS; the fingerprint is what stops it', () => {
    // With invisible suffixes now refused, the remaining free input is the MITM key itself. Even if an attacker grinds a
    // key until the 20-bit SAS matches, the 64-bit key fingerprint shown next to it differs.
    expect(pairingFingerprint(deviceKeyHash(m.publicKey))).not.toBe(pairingFingerprint(honest.keyHash));
    expect(pairingFingerprint(honest.keyHash)).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} … [0-9A-F]{4} [0-9A-F]{4}$/);
    // and verifyPairingResponse hands the approver the fingerprint to display
    const store = new PairingSessionStore();
    store.add(offer);
    const v = verifyPairingResponse(honest.response, store, now);
    expect(v.fingerprint).toBe(pairingFingerprint(honest.keyHash));
    expect(v.sas).toBe(pairingSas(honest.challengeHash));
  });

  it('QR frame injection: a foreign frame cannot be mixed into a response that then verifies', () => {
    const frames = toResponseFrames(encodePairingResponse(honest.response));
    const evil = toResponseFrames(encodePairingResponse(createPairingResponse(offer, m, 'Pixel 8').response));
    const asm = new FrameAssembler();
    asm.add(evil[0]!); // attacker frame seen first
    let out: Uint8Array | null = null;
    for (const f of frames.slice(1)) out = asm.add(f);
    expect(out).not.toBeNull();
    const store = new PairingSessionStore();
    store.add(offer);
    // the spliced blob fails proof of possession; nothing is enrolled
    expect(() => verifyPairingResponse({ ...honest.response, publicKey: out!.slice(17, 17 + 1952) }, store, now)).toThrow(/possession/);
    expect(() => asm.add(frames[0]!)).toThrow(/conflicting/);
  });
});

describe('RT-K2b: the extension handoff link never survives redaction', () => {
  it('fragment token `t=` is removed', () => {
    const out = redactString('opened http://127.0.0.1:4317/handoff#job=job_0123456789abcdef&t=0123456789abcdef0123456789abcdef&ext=abcdefghijklmnopabcdefghijklmnop');
    expect(out).not.toContain('0123456789abcdef0123456789abcdef');
  });
});
