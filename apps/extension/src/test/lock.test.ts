import { describe, expect, it } from 'vitest';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';

const PASS = 'correct horse battery';

describe('device key lock state machine', () => {
  it('no_key → create → locked → unlock → unlocked → lock', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    expect((await call(app, 'state.get')).lock).toBe('no_key');
    await expect(call(app, 'vault.create', { passphrase: 'short', label: 'Laptop' })).rejects.toMatchObject({ code: 'invalid_payload' });
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    expect((await call(app, 'state.get')).lock).toBe('locked');
    await expect(call(app, 'vault.create', { passphrase: PASS, label: 'Again' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(call(app, 'vault.unlock', { passphrase: 'wrong passphrase!' })).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect((await call(app, 'state.get')).lock).toBe('locked');
    await call(app, 'vault.unlock', { passphrase: PASS });
    expect((await call(app, 'state.get')).lock).toBe('unlocked');
    expect((await call(app, 'vault.selfTest')).ok).toBe(true);
    await call(app, 'vault.lock');
    expect((await call(app, 'state.get')).lock).toBe('locked');
    await expect(call(app, 'vault.selfTest')).rejects.toMatchObject({ code: 'locked' });
  });

  it('auto-locks after the idle timeout via the alarm, and activity extends it', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    await call(app, 'settings.update', { idleLockMinutes: 2 });
    await call(app, 'vault.unlock', { passphrase: PASS });
    const a1 = fx.alarms.get('omega.autolock')!;
    expect(a1.scheduledTime).toBe(fx.now() + 2 * 60_000);
    fx.advance(90_000);
    await call(app, 'vault.touch');
    expect(fx.alarms.get('omega.autolock')!.scheduledTime).toBe(fx.now() + 2 * 60_000);
    fx.advance(90_000);
    await app.onAlarm('omega.autolock'); // early/stale alarm: re-arms, stays unlocked
    expect((await call(app, 'state.get')).lock).toBe('unlocked');
    fx.advance(31_000);
    await app.onAlarm('omega.autolock');
    expect((await app.vault.state())).toBe('locked');
    expect(fx.session.data.has('omega.session')).toBe(false);
  });

  it('locks at the 30 minute absolute limit even with constant activity, also across worker restarts', async () => {
    const fx = makeEnv();
    let app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    await call(app, 'vault.unlock', { passphrase: PASS });
    for (let i = 0; i < 7; i++) {
      fx.advance(4 * 60_000);
      await call(app, 'vault.touch');
    }
    app = makeApp(fx); // restart keeps the session (storage.session) …
    expect(await app.vault.state()).toBe('unlocked');
    fx.advance(3 * 60_000); // 31 min since unlock
    await app.boot(); // … but boot re-checks the clock
    expect(await app.vault.state()).toBe('locked');
  });

  it('wipe needs the typed phrase and a backup acknowledgement', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    await expect(call(app, 'vault.wipe', { confirmText: 'yes', backupAcknowledged: true })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'vault.wipe', { confirmText: 'ERASE THIS DEVICE KEY', backupAcknowledged: false })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect((await call(app, 'state.get')).lock).toBe('locked');
    await call(app, 'vault.wipe', { confirmText: 'ERASE THIS DEVICE KEY', backupAcknowledged: true });
    expect((await call(app, 'state.get')).lock).toBe('no_key');
  });

  it('rate-limits unlock attempts', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    const codes: string[] = [];
    for (let i = 0; i < 7; i++) codes.push(await call(app, 'vault.unlock', { passphrase: `wrong-${i}-passphrase` }).then(() => 'ok', (e) => e.code));
    expect(codes.slice(0, 5)).toEqual(Array(5).fill('bad_passphrase'));
    expect(codes.slice(5)).toEqual(['rate_limited', 'rate_limited']);
  });
});

describe('below-policy device key containers (key-lifecycle §9)', () => {
  it('unlock refuses an old weak container with weak_kdf; vault.reencrypt upgrades it in place, then unlock works', async () => {
    const fx = makeEnv();
    await call(makeApp(fx), 'vault.create', { passphrase: PASS, label: 'Old key' }); // test KDF: argon2id 64 KiB, t=1
    const before = await call(makeApp(fx), 'state.get');
    // A production-like worker: no weak-KDF allowance; re-encrypts to the OWASP floor to keep the test fast.
    const app = makeApp(fx, { allowWeakKdf: false, kdf: { kind: 'argon2id', mKiB: 19_456, t: 2, p: 1 } });
    await expect(call(app, 'vault.unlock', { passphrase: PASS })).rejects.toMatchObject({ code: 'weak_kdf' });
    expect((await call(app, 'state.get')).lock).toBe('locked');
    await expect(call(app, 'vault.reencrypt', { passphrase: 'wrong passphrase!' })).rejects.toMatchObject({ code: 'bad_passphrase' });
    const r = await call(app, 'vault.reencrypt', { passphrase: PASS });
    expect(r).toEqual({ upgraded: true, kdf: 'argon2id m=19456KiB t=2 p=1' });
    const after = await call(app, 'state.get');
    expect(after.vault.keyHash).toBe(before.vault.keyHash);
    expect(after.vault.kdf).toBe('argon2id m=19456KiB t=2 p=1');
    expect(await call(app, 'vault.reencrypt', { passphrase: PASS })).toMatchObject({ upgraded: false });
    await call(app, 'vault.unlock', { passphrase: PASS });
    expect((await call(app, 'state.get')).lock).toBe('unlocked');
    expect((await call(app, 'audit.list')).some((e: { text: string }) => /re-encrypted with current settings/.test(e.text))).toBe(true);
  });
});
