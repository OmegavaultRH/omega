import { describe, expect, it } from 'vitest';
import { toHex } from 'viem';
import { LOCAL_KEYS } from '../shared/store.ts';
import { makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call, swapCreate } from './helpers.ts';

const PASS = 'a very particular passphrase 42';

describe('storage never contains plaintext secrets', () => {
  it('after create/unlock/lock/jobs/diagnostics, local and session hold no passphrase or seed', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'onboarding.complete', { choice: 'watch' });
    await call(app, 'watch.set', { address: '0x000000000000000000000000000000000000dEaD' });
    await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
    await call(app, 'vault.unlock', { passphrase: PASS });
    const seedHex = await app.vault.withSeed((s) => toHex(s).slice(2));
    await call(app, 'jobs.create', swapCreate('idem_storage_0000001', fx.now() + 30_000));
    const diag = JSON.stringify(await call(app, 'diagnostics.preview'));
    await call(app, 'audit.list');

    const local = fx.local.dump();
    const session = fx.session.dump();
    for (const blob of [local, session, diag]) {
      expect(blob).not.toContain(PASS);
      expect(blob.toLowerCase()).not.toContain(seedHex);
    }
    // the session holds the seed only wrapped (unlocked state); the local area only the OMGK container
    expect(session).toContain('"wrapped"');
    expect([...fx.local.data.keys()].every((k) => LOCAL_KEYS.has(k))).toBe(true);
    // request ledger never caches unlock/create responses with data
    expect(session).not.toMatch(/passphrase/i);
    // diagnostics masks addresses and excludes the container
    expect(diag).not.toContain('000000000000000000000000000000000000dEaD');
    expect(diag).not.toContain(JSON.parse(local.length ? fx.local.dump() : '{}')['omega.vault'].container);

    await call(app, 'vault.lock');
    expect(fx.session.dump()).not.toContain('"wrapped"');
  });

  it('marks session storage TRUSTED_CONTEXTS on boot', async () => {
    const fx = makeEnv();
    await makeApp(fx).boot();
    expect(fx.session.accessLevel).toBe('TRUSTED_CONTEXTS');
  });

  it('tampered or corrupt storage falls back to defaults instead of crashing', async () => {
    const fx = makeEnv();
    fx.local.data.set('omega.settings', { idleLockMinutes: 999 });
    fx.local.data.set('omega.jobs', 'garbage');
    const app = makeApp(fx);
    const s = await app.handle(msg('state.get'), { id: fx.env.runtimeId, url: `${fx.env.extensionOrigin}/popup.html` }, 'internal');
    expect(s).toMatchObject({ ok: true, data: { settings: { idleLockMinutes: 5 }, jobs: [] } });
  });
});
