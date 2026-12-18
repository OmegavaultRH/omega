/**
 * Red-team regression tests for the extension: spoofed senders, handoff token
 * reuse across tabs/origins, concurrent replays, and job state across worker restarts.
 */
import { describe, expect, it } from 'vitest';
import { contentSender, internalSender, makeApp, makeEnv, msg, RUNTIME_ID } from './fakeEnv.ts';
import { call, swapCreate } from './helpers.ts';

const WEB = { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } };
const WEB_TAB2 = { ...WEB, tab: { id: 10 } };
const HASH = `0x${'ab'.repeat(32)}`;
const HASH2 = `0x${'cd'.repeat(32)}`;
const tx = { to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: '0x095ea7b3', value: '0' };

async function confirmed(app: ReturnType<typeof makeApp>, now: number, key = 'idem_rt_000000000000001') {
  const { job, digest } = await call(app, 'jobs.create', swapCreate(key, now + 600_000));
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
  const h = await call(app, 'jobs.handoff', { jobId: job.id });
  return { jobId: job.id as string, token: new URLSearchParams(h.url.split('#')[1]).get('t')! };
}

describe('RT-E1: one handoff link opened in two tabs must not reach two wallets', () => {
  it('the second handoff.get with the same token is refused', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external')).toMatchObject({ ok: true });
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB_TAB2, 'external')).toMatchObject({ ok: false, error: { code: 'conflict' } });
  });

  it('Authorize again (tab closed unsigned) issues a fresh token; the old one can only still report or reject', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    const h2 = await call(app, 'jobs.handoff', { jobId });
    const token2 = new URLSearchParams(h2.url.split('#')[1]).get('t')!;
    expect(token2).not.toBe(token);
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external')).toMatchObject({ ok: false });
    expect(await app.handle(msg('handoff.get', { jobId, token: token2 }), WEB_TAB2, 'external')).toMatchObject({ ok: true });
    // The first tab may already have asked its wallet; its report must still land (and then kill the second).
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true, data: { state: 'submitted' } });
    expect(await app.handle(msg('handoff.report', { jobId, token: token2, txHash: HASH2, chainId: 4663 }), WEB_TAB2, 'external')).toMatchObject({ ok: false, error: { code: 'conflict' } });
  });

  it('an unfetched live token is reused (double-click on Authorize opens the same single link)', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    const again = await call(app, 'jobs.handoff', { jobId });
    expect(new URLSearchParams(again.url.split('#')[1]).get('t')).toBe(token);
  });

  it('the state survives a worker restart: a restarted worker still refuses the second fetch', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    const app2 = makeApp(fx);
    expect(await app2.handle(msg('handoff.get', { jobId, token }), WEB_TAB2, 'external')).toMatchObject({ ok: false, error: { code: 'conflict' } });
  });
});

describe('RT-E2: concurrent replays', () => {
  it('two different hashes reported at the same time: exactly one wins', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    const [a, b] = await Promise.all([
      app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external'),
      app.handle(msg('handoff.report', { jobId, token, txHash: HASH2, chainId: 4663 }), WEB, 'external'),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });

  it('the same mutating request id sent twice concurrently runs once', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await app.local.write('omega.grants', (await import('../shared/store.ts')).GrantsSchema, { grants: [{ origin: 'https://app.uniswap.org', grantedAt: 0, scriptIds: [] }] });
    const m = msg('dapp.review', { tx }, 'dup_review_0001');
    const [a, b] = await Promise.all([app.handle(m, contentSender('https://app.uniswap.org'), 'content'), app.handle(m, contentSender('https://app.uniswap.org'), 'content')]);
    expect(a.ok || b.ok).toBe(true);
    expect(fx.opened.filter((p) => p.startsWith('dashboard.html#/review/'))).toHaveLength(1);
  });

  it('a confirmed job is never re-confirmed into a second handoff after a restart', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true });
    const app2 = makeApp(fx);
    await expect(call(app2, 'jobs.handoff', { jobId })).rejects.toMatchObject({ code: 'conflict' });
    await expect(call(app2, 'jobs.event', { jobId, event: { type: 'USER_CONFIRMED', reviewedDigest: 'x' } })).rejects.toBeDefined();
  });
});

describe('RT-E3: sender spoofing matrix', () => {
  const granted = 'https://app.uniswap.org';
  async function grantedApp() {
    const fx = makeEnv();
    const app = makeApp(fx);
    await app.local.write('omega.grants', (await import('../shared/store.ts')).GrantsSchema, { grants: [{ origin: granted, grantedAt: 0, scriptIds: [] }] });
    return { fx, app };
  }
  const review = () => msg('dapp.review', { tx });
  const cases: [string, Record<string, unknown>][] = [
    ['sandboxed iframe (opaque origin)', contentSender(granted, { origin: 'null', frameId: 3 })],
    ['sandboxed top-level document (opaque origin)', contentSender(granted, { origin: 'null' })],
    ['data: URL top frame', contentSender(granted, { url: 'data:text/html,<p>x', origin: 'null' })],
    ['about:blank popup claiming another origin', contentSender(granted, { url: 'about:blank', origin: 'https://evil.example' })],
    ['subdomain of a granted origin', contentSender('https://evil.app.uniswap.org')],
    ['look-alike suffix', contentSender('https://app.uniswap.org.evil.example')],
    ['http downgrade of a granted origin', contentSender('http://app.uniswap.org')],
    ['explicit :443 port', contentSender(granted, { url: 'https://app.uniswap.org:443/x', origin: 'https://app.uniswap.org:443' })],
    ['child frame of a granted page', contentSender(granted, { frameId: 2 })],
    ['url/origin disagreement', contentSender(granted, { url: 'https://evil.example/x' })],
    ['prerendered document', contentSender(granted, { documentLifecycle: 'prerender' })],
    ['no tab (extension service worker of another extension)', contentSender(granted, { tab: undefined })],
    ['another extension id', contentSender(granted, { id: 'z'.repeat(32) })],
  ];
  for (const [name, sender] of cases) {
    it(`refuses: ${name}`, async () => {
      const { app, fx } = await grantedApp();
      const r = await app.handle(review(), sender as never, 'content');
      expect(r.ok).toBe(false);
      expect(fx.opened).toHaveLength(0);
    });
  }
  it('a granted content script cannot call internal types (vault.wipe, permissions.grant, jobs.handoff)', async () => {
    const { app } = await grantedApp();
    for (const [type, payload] of [['vault.wipe', { confirmText: 'ERASE THIS DEVICE KEY', backupAcknowledged: true }], ['permissions.grant', { origin: 'https://evil.example' }], ['jobs.handoff', { jobId: 'job_00000000' }], ['handoff.get', { jobId: 'job_00000000', token: '0'.repeat(32) }]] as const) {
      expect(await app.handle(msg(type, payload), contentSender(granted) as never, 'content')).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
    }
  });
  it('a web page that reaches the internal channel with a forged extension URL but a foreign id is refused', async () => {
    const { app } = await grantedApp();
    const forged = { ...internalSender, id: 'z'.repeat(32) };
    expect(await app.handle(msg('vault.wipe', { confirmText: 'ERASE THIS DEVICE KEY', backupAcknowledged: true }), forged as never, 'internal')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await app.handle(msg('state.get'), { id: RUNTIME_ID, url: `${granted}/x`, origin: granted } as never, 'internal')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
  });
  it('handoff from a non-allow-listed origin or a child frame is refused even with a valid token', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    expect(await app.handle(msg('handoff.get', { jobId, token }), { url: 'https://evil.example/handoff', origin: 'https://evil.example', frameId: 0 } as never, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await app.handle(msg('handoff.get', { jobId, token }), { ...WEB, frameId: 1 } as never, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await app.handle(msg('handoff.get', { jobId, token }), { ...WEB, origin: 'null' } as never, 'external')).toMatchObject({ ok: false });
  });
  it('prototype-pollution shaped payloads are rejected by the strict schemas and pollute nothing', async () => {
    const { app } = await grantedApp();
    const raw = JSON.parse('{"v":1,"id":"proto_000001","type":"dapp.review","payload":{"tx":{"to":"0x5fc5360d0400a0fd4f2af552add042d716f1d168","__proto__":{"polluted":true}}}}');
    const r = await app.handle(raw, contentSender(granted) as never, 'content');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(r.ok).toBe(false);
    const raw2 = JSON.parse('{"v":1,"id":"proto_000002","type":"__proto__","payload":{}}');
    expect(await app.handle(raw2, contentSender(granted) as never, 'content')).toMatchObject({ ok: false, error: { code: 'unknown_type' } });
  });
});

describe('RT-H4: handoff.report is bound to a fetching token and refused after expiry + grace', () => {
  const GRACE = 10 * 60_000;
  it('a token whose tab never fetched the transaction cannot report a hash (leaked link)', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect((await app.jobs.get(jobId)).state).toBe('authorizing');
  });

  it('a slow wallet still lands its hash after expiry, inside the grace window', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    fx.advance(600_000 + GRACE - 1_000); // past the token expiry (quote 10 min), still inside the grace
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true, data: { state: 'submitted' } });
  });

  it('after expiry + grace the report is refused and the job is not marked submitted', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    fx.advance(600_000 + GRACE);
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'expired' } });
    expect((await app.jobs.get(jobId)).txHash).toBeUndefined();
  });

  it('a retired token keeps its own window only if its tab fetched; an unfetched retired token cannot report', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmed(app, fx.now(), 'idem_rt_bind_000000001');
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external'); // tab 1 fetches
    const h2 = await call(app, 'jobs.handoff', { jobId }); // Authorize again → token 1 retired (fetched)
    const token2 = new URLSearchParams(h2.url.split('#')[1]).get('t')!;
    fx.advance(700_000); // token 2 expires unfetched (quote 10 min)
    expect((await app.jobs.all()).handoffs[jobId]!.retiredFetched?.[token]).toBeDefined();
    expect(await app.handle(msg('handoff.report', { jobId, token: token2, txHash: HASH2, chainId: 4663 }), WEB_TAB2, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true });
  });
});
