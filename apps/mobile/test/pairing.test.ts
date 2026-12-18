import { describe, expect, it } from 'vitest';
import { PairingError, encodePairingOffer, createPairingOffer } from '@omega/crypto';
import { acceptOffer, classifyScan, formatCountdown, markDeviceLinked, PairingApprover, respondToOffer } from '../src/lib/pairingFlow';

const VAULT = `0x${'ab'.repeat(20)}` as const;
const A_KEY = `0x${'cd'.repeat(32)}` as const;
const NOW = 1_900_000_000n;
const OPTS = { passphrase: 'new device passphrase', kdf: { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const, allowWeakKdf: true };

function pair() {
  const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: A_KEY });
  const { qr, offer } = approver.start(NOW);
  const ctx = acceptOffer(qr, { nowSeconds: NOW + 5n });
  const b = respondToOffer(ctx.offer, 'Pixel 9 (work)', OPTS);
  return { approver, qr, offer, ctx, b };
}

describe('QR pairing (key-lifecycle §5)', () => {
  it('both screens derive the same SAS and A builds ENROLL_DEVICE only after SAS confirmation', () => {
    const { approver, ctx, b } = pair();
    expect(ctx.vault.toLowerCase()).toBe(VAULT);
    expect(ctx.secondsLeft).toBe(295);
    let v = null;
    for (const f of b.frames) v = approver.addFrame(f, NOW + 10n);
    expect(v).not.toBeNull();
    expect(v!.sas).toBe(b.sas);
    expect(b.sas).toMatch(/^\d{3} \d{3}$/);
    // RT-K3: the 20-bit SAS alone can be ground offline; both screens must also show the same 64-bit key fingerprint.
    expect(v!.fingerprint).toBe(b.fingerprint);
    expect(b.fingerprint).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} … [0-9A-F]{4} [0-9A-F]{4}$/);
    expect(() => approver.approve({ sasConfirmed: false, nonce: 0n, nowSeconds: NOW + 11n })).toThrow(PairingError);
    const action = approver.approve({ sasConfirmed: true, nonce: 3n, nowSeconds: NOW + 12n });
    expect(action.actionType).toBe(4);
    expect(action.dataHash).toBe(b.keyHash);
    expect(action.extra).toBe(b.challengeHash);
    expect(action.expiry <= NOW + 300n).toBe(true);
  });

  it('B keeps its own key: the container binds the vault and chain from the offer', async () => {
    const { b } = pair();
    const { openContainer } = await import('@omega/crypto');
    const { seed, header } = openContainer(b.container, OPTS.passphrase, { keyHash: b.keyHash, allowBelowPolicy: true });
    expect(header.vault).toBe(VAULT);
    expect(header.chainId).toBe(4663n);
    seed.fill(0);
  });

  it('the QR offer carries no secret material', () => {
    const { qr, b } = pair();
    expect(qr).not.toMatch(/[0-9a-f]{65,}/);
    for (const f of b.frames) expect(f.startsWith('omega-pairresp:v1/')).toBe(true);
  });

  it('rejects replay of a used session', () => {
    const { approver, b } = pair();
    for (const f of b.frames) approver.addFrame(f, NOW + 10n);
    approver.approve({ sasConfirmed: true, nonce: 0n, nowSeconds: NOW + 12n });
    expect(() => approver.approve({ sasConfirmed: true, nonce: 1n, nowSeconds: NOW + 13n })).toThrow(/already used/);
  });

  it('rejects a response from another session (anti-spoof)', () => {
    const { approver } = pair();
    const other = createPairingOffer({ chainId: 4663, vault: VAULT, approverKeyHash: A_KEY, nowSeconds: NOW });
    const evil = respondToOffer(other, 'attacker', OPTS);
    let err: unknown;
    try {
      for (const f of evil.frames) approver.addFrame(f, NOW + 10n);
    } catch (e) {
      err = e;
    }
    expect((err as PairingError).code).toBe('unknown_session');
  });

  it('a substituted key changes the SAS (or fails possession)', () => {
    const { approver, ctx, b } = pair();
    const attacker = respondToOffer(ctx.offer, 'Pixel 9 (work)', OPTS);
    let v = null;
    for (const f of attacker.frames) v = approver.addFrame(f, NOW + 10n);
    expect(v!.sas).not.toBe(b.sas); // user sees different codes on the two screens and stops
  });

  it('rejects expired and far-future offers', () => {
    const { qr } = pair();
    expect(() => acceptOffer(qr, { nowSeconds: NOW + 301n })).toThrow(/expired/);
    const far = encodePairingOffer({ ...createPairingOffer({ chainId: 4663, vault: VAULT, approverKeyHash: A_KEY, nowSeconds: NOW }), expiry: NOW + 5000n });
    expect(() => acceptOffer(far, { nowSeconds: NOW })).toThrow(/too far/);
  });

  it('rejects an offer for a different vault than the one selected', () => {
    const { qr } = pair();
    expect(() => acceptOffer(qr, { nowSeconds: NOW, expectedVault: `0x${'ef'.repeat(20)}` })).toThrow(/different vault/);
  });

  it('rejects unsupported chains and malformed codes', () => {
    const bad = encodePairingOffer({ ...createPairingOffer({ chainId: 4663, vault: VAULT, approverKeyHash: A_KEY, nowSeconds: NOW }), chainId: 1 });
    expect(() => acceptOffer(bad, { nowSeconds: NOW })).toThrow(/not supported/);
    expect(() => acceptOffer('omega-pair:v2?c=4663', { nowSeconds: NOW })).toThrow(PairingError);
  });

  it('expired session cannot be verified on A', () => {
    const { approver, b } = pair();
    let err: unknown;
    try {
      for (const f of b.frames) approver.addFrame(f, NOW + 400n);
    } catch (e) {
      err = e;
    }
    expect((err as PairingError).code).toBe('expired');
  });

  it('scan classifier refuses secret material and accepts addresses', () => {
    expect(classifyScan(`0x${'a'.repeat(64)}`).kind).toBe('secret_refused');
    expect(classifyScan('legal winner thank year wave sausage worth useful legal winner thank yellow').kind).toBe('secret_refused');
    expect(classifyScan(`ethereum:0x${'a'.repeat(40)}@4663`)).toMatchObject({ kind: 'address' });
    expect(classifyScan('omega-pair:v1?c=1').kind).toBe('pair_offer');
    expect(classifyScan('hello').kind).toBe('unknown');
  });

  it('countdown formatting', () => {
    expect(formatCountdown(299)).toBe('4:59');
    expect(formatCountdown(-3)).toBe('0:00');
  });
});

describe('shared pairing helpers (@omega/crypto) behind the phone flow', () => {
  it('respondToOffer keeps its shape, adds the answer text, and defaults to the OWASP-floor KDF on phones', async () => {
    const { parseContainerHeader, DEVICE_KDF_OWASP_FLOOR, pairingAnswerText } = await import('@omega/crypto');
    const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: A_KEY });
    const ctx = acceptOffer(approver.start(NOW).qr, { nowSeconds: NOW + 1n });
    const b = respondToOffer(ctx.offer, 'Phone', { passphrase: 'a long device passphrase' });
    expect(Object.keys(b).sort()).toEqual(['challengeHash', 'container', 'fingerprint', 'frames', 'keyHash', 'sas', 'text'].sort());
    expect(b.text).toBe(pairingAnswerText(b.frames));
    expect(parseContainerHeader(b.container).kdf).toEqual(DEVICE_KDF_OWASP_FLOOR);
    expect(() => respondToOffer(ctx.offer, 'Phone', { passphrase: 'short' })).toThrow(/10 characters/);
  });

  it('a real-offer answer pasted as text verifies on the vault device, with the typed-code check', async () => {
    const { PairingApprover: SharedApprover } = await import('@omega/crypto');
    expect(PairingApprover).toBe(SharedApprover);
    const { approver, b } = pair();
    const v = approver.addText(b.text, NOW + 10n);
    expect(v.sas).toBe(b.sas);
    expect(v.newDeviceKeyHash).toBe(b.keyHash);
    expect(() => approver.approve({ sasConfirmed: true, nonce: 0n, nowSeconds: NOW + 11n, typedCode: '000 000' === b.sas ? '111111' : '000000' })).toThrow(/code you typed/);
    const action = approver.approve({ sasConfirmed: true, nonce: 0n, nowSeconds: NOW + 12n, typedCode: b.sas.replace(' ', '') });
    expect(action.dataHash).toBe(b.keyHash);
  });

  it('an incomplete pasted answer is refused', () => {
    const { approver, b } = pair();
    expect(() => approver.addText(b.frames.slice(1).join('\n'), NOW + 10n)).toThrow(/incomplete/);
  });
});

describe('markDeviceLinked', () => {
  const K1 = `0x${'11'.repeat(32)}`;
  const K2 = `0x${'22'.repeat(32)}`;
  const devices = [
    { keyHash: K1, label: 'Phone', addedAt: 1, status: 'enroll-prepared' as const, thisDevice: true },
    { keyHash: K2, label: 'Laptop', addedAt: 2, status: 'revoke-prepared' as const, thisDevice: false },
  ];

  it('marks only the waiting record for that key active (case-insensitive) and leaves the rest', () => {
    const out = markDeviceLinked(devices, K1.toUpperCase().replace('0X', '0x'));
    expect(out[0]).toEqual({ ...devices[0], status: 'active-local' });
    expect(out[1]).toBe(devices[1]);
    expect(devices[0]!.status).toBe('enroll-prepared');
  });

  it('does not revive a device that is being removed, and ignores unknown keys', () => {
    expect(markDeviceLinked(devices, K2)).toEqual(devices);
    expect(markDeviceLinked(devices, `0x${'33'.repeat(32)}`)).toEqual(devices);
  });
});
