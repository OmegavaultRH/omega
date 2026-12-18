import { describe, expect, it } from 'vitest';
import { contentSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';

const O = 'https://app.uniswap.org';
const TX = { to: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7', data: '0x', value: '0' };

describe('per-origin permissions', () => {
  it('refuses to grant without the browser permission, and only https', async () => {
    const fx = makeEnv({ build: { flavour: 'prod', handoffOrigins: [] } });
    const app = makeApp(fx);
    await expect(call(app, 'permissions.grant', { origin: O })).rejects.toMatchObject({ code: 'permission_missing' });
    fx.origins.add('http://localhost:3000/*');
    await expect(call(app, 'permissions.grant', { origin: 'http://localhost:3000' })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect(fx.scripts.size).toBe(0);
  });

  it('grant registers exactly two top-frame scripts for that origin; revoke removes scripts and permission', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    fx.origins.add(`${O}/*`);
    const list = await call(app, 'permissions.grant', { origin: O });
    expect(list).toHaveLength(1);
    const scripts = [...fx.scripts.values()];
    expect(scripts.map((s) => [s.matches, s.allFrames, s.world, s.js])).toEqual([
      [[`${O}/*`], false, 'ISOLATED', ['content.js']],
      [[`${O}/*`], false, 'MAIN', ['inpage.js']],
    ]);
    // granting twice does not duplicate registrations
    await call(app, 'permissions.grant', { origin: O });
    expect(fx.scripts.size).toBe(2);
    expect((await app.handle(msg('dapp.hello'), contentSender(O), 'content')).ok).toBe(true);

    await call(app, 'permissions.revoke', { origin: O });
    expect(fx.scripts.size).toBe(0);
    expect(fx.origins.has(`${O}/*`)).toBe(false);
    expect(fx.removedPermissions).toEqual(['scripting']); // last site gone → optional `scripting` dropped too
    expect(await app.handle(msg('dapp.review', { tx: TX }), contentSender(O), 'content')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
  });

  it('reconciles when the user removes access in the browser UI', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    fx.origins.add(`${O}/*`);
    await call(app, 'permissions.grant', { origin: O });
    fx.origins.delete(`${O}/*`);
    expect(await app.grants.reconcile()).toEqual([O]);
    expect(fx.scripts.size).toBe(0);
    expect(await call(app, 'permissions.list')).toEqual([]);
  });

  it('flags lookalike origins in the permission list', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    fx.origins.add('https://app.unisvvap.org/*');
    const list = await call(app, 'permissions.grant', { origin: 'https://app.unisvvap.org' });
    expect(list[0].findings.map((f: { code: string }) => f.code)).toContain('lookalike');
  });
});
