import { describe, expect, it } from 'vitest';
import { MLDSA65, PairingApprover, encodePairingOffer, fromBase64Url, type PairingOffer } from '@omega/crypto';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { NO_LEDGER_PAYLOAD, MUTATING } from '../shared/messages.ts';

const PASS = 'correct horse battery';
const VAULT = '0x1234567890abcdef1234567890abcdef12345678' as const;
const APPROVER = `0x${'ab'.repeat(32)}` as const;

async function unlockedApp(flavour: 'dev' | 'prod' = 'dev') {
  const fx = flavour === 'prod' ? makeEnv({ build: { flavour: 'prod', handoffOrigins: [] } }) : makeEnv();
  const app = makeApp(fx);
  await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
  await call(app, 'vault.unlock', { passphrase: PASS });
  return { fx, app };
}

const secs = (fx: { now(): number }) => BigInt(Math.floor(fx.now() / 1000));

function approver(fx: { now(): number }, chainId = 4663) {
  const a = new PairingApprover({ chainId, vault: VAULT, approverKeyHash: APPROVER });
  const { qr, offer } = a.start(secs(fx));
  return { a, qr, offer };
}

describe('vault.pairAnswer (QR pairing, this extension as the new device)', () => {
  it('answers a valid offer with the existing device key; the vault device verifies it and builds ENROLL_DEVICE', async () => {
    const { fx, app } = await unlockedApp();
    const { keyHash } = (await call(app, 'state.get')).vault;
    const { a, qr, offer } = approver(fx);
    const r = await call(app, 'vault.pairAnswer', { offer: qr, label: 'Laptop browser' });
    expect(Object.keys(r).sort()).toEqual(['chainId', 'expiry', 'fingerprint', 'frames', 'keyHash', 'sas', 'text', 'vault']);
    expect(r.keyHash).toBe(keyHash);
    expect(r.vault).toBe(VAULT);
    expect(r.chainId).toBe(4663);
    expect(r.expiry).toBe(Number(offer.expiry));
    expect(r.sas).toMatch(/^\d{3} \d{3}$/);
    expect(r.text).toBe(r.frames.join('\n'));
    expect(r.frames.length).toBeGreaterThan(1);

    const v = a.addText(r.text, secs(fx));
    expect(v.sas).toBe(r.sas);
    expect(v.fingerprint).toBe(r.fingerprint);
    expect(v.newDeviceKeyHash).toBe(keyHash);
    expect(v.label).toBe('Laptop browser');
    const action = a.approve({ sasConfirmed: true, nonce: 0n, nowSeconds: secs(fx), typedCode: r.sas });
    expect(action.dataHash).toBe(keyHash);
    expect(action.extra).toBe(v.challengeHash);
    expect(action.deviceKeyHash).toBe(APPROVER);

    // Only public data: the frames carry exactly version ‖ sessionId ‖ public key ‖ signature ‖ label, nothing more.
    const bytes = r.frames.reduce((n: number, f: string) => n + fromBase64Url(f.split('/')[3]!).length, 0);
    expect(bytes).toBe(1 + 16 + MLDSA65.publicKeyBytes + MLDSA65.signatureBytes + 1 + 'Laptop browser'.length);
  });

  it('is not recorded in the request ledger (not mutating, never cached)', () => {
    expect(MUTATING.has('vault.pairAnswer')).toBe(false);
    expect(NO_LEDGER_PAYLOAD.has('vault.pairAnswer')).toBe(true);
  });

  it('refuses when the device key is locked, or when there is no key', async () => {
    const { fx, app } = await unlockedApp();
    await call(app, 'vault.lock');
    const { qr } = approver(fx);
    await expect(call(app, 'vault.pairAnswer', { offer: qr, label: 'Laptop' })).rejects.toMatchObject({ code: 'locked' });

    const fx2 = makeEnv();
    const app2 = makeApp(fx2);
    await expect(call(app2, 'vault.pairAnswer', { offer: approver(fx2).qr, label: 'Laptop' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses an expired offer with code "expired"', async () => {
    const { fx, app } = await unlockedApp();
    const { qr } = approver(fx);
    fx.advance(301_000);
    await expect(call(app, 'vault.pairAnswer', { offer: qr, label: 'Laptop' })).rejects.toMatchObject({ code: 'expired' });
  });

  it('refuses malformed, other-version, unsupported-chain and far-future offers', async () => {
    const { fx, app } = await unlockedApp('prod');
    const { qr, offer } = approver(fx);
    const bad = [
      'hello',
      qr.replace('omega-pair:v1', 'omega-pair:v2'),
      qr.replace('&a=', '&a=00&x='),
      `${qr}&c=1`,
      qr.replace(/&v=0x[0-9a-f]{40}/, '&v=0x1234'),
      qr.toUpperCase(),
      `${qr}​`,
      encodePairingOffer({ ...offer, chainId: 1 } as PairingOffer),
      encodePairingOffer({ ...offer, chainId: 31337 } as PairingOffer), // local devnet only in dev builds
      encodePairingOffer({ ...offer, expiry: offer.expiry + 3600n } as PairingOffer),
      'x'.repeat(513),
    ];
    for (const o of bad) await expect(call(app, 'vault.pairAnswer', { offer: o, label: 'Laptop' }), o.slice(0, 40)).rejects.toMatchObject({ code: 'invalid_payload' });
  });

  it('accepts the local devnet (31337) in dev builds', async () => {
    const { fx, app } = await unlockedApp('dev');
    const { a, qr } = approver(fx, 31337);
    const r = await call(app, 'vault.pairAnswer', { offer: qr, label: 'Dev' });
    expect(a.addText(r.text, secs(fx)).sas).toBe(r.sas);
  });

  it('refuses device names with invisible, bidi or odd-space characters', async () => {
    const { fx, app } = await unlockedApp();
    const { qr } = approver(fx);
    for (const label of ['Laptop​', 'Lap‮top', 'Laptop️', ' Laptop', 'Lap  top', 'Lap top', 'Lap\ntop', 'é', 'x'.repeat(65), '', 'é'.repeat(33)]) {
      await expect(call(app, 'vault.pairAnswer', { offer: qr, label }), JSON.stringify(label)).rejects.toMatchObject({ code: 'invalid_payload' });
    }
    // Plain names still work after the refusals (nothing was consumed).
    expect((await call(app, 'vault.pairAnswer', { offer: qr, label: 'Büro-Laptop 2' })).sas).toMatch(/^\d{3} \d{3}$/);
  });
});
