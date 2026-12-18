import { describe, expect, it } from 'vitest';
import { contentSender, internalSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call, swapCreate } from './helpers.ts';

const WEB = { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } };
const HASH = `0x${'ab'.repeat(32)}`;
const HASH2 = `0x${'cd'.repeat(32)}`;

async function confirmedJob(app: ReturnType<typeof makeApp>, now: number) {
  const { job, digest } = await call(app, 'jobs.create', swapCreate('idem_swap_0000000000001', now + 30_000));
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
  const h = await call(app, 'jobs.handoff', { jobId: job.id });
  const token = new URLSearchParams(h.url.split('#')[1]).get('t')!;
  return { jobId: job.id as string, token, url: h.url as string };
}

describe('request-id dedupe', () => {
  it('replays a finished mutating request from the ledger instead of running it again', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const m = msg('jobs.create', swapCreate('idem_a_0000000000001', fx.now() + 30_000), 'same_request_id');
    const a = await app.handle(m, internalSender, 'internal');
    const b = await app.handle(m, internalSender, 'internal');
    expect(b).toEqual(a);
    expect(Object.keys((await app.jobs.all()).jobs)).toHaveLength(1);
  });

  it('a request that was in flight when the worker died answers in_progress, not a second execution', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await app.ledger.begin('internal', 'killed_mid_flight');
    const app2 = makeApp(fx); // worker restarted: fresh memory, same storage
    const r = await app2.handle(msg('jobs.create', swapCreate('idem_b_0000000000001', fx.now() + 30_000), 'killed_mid_flight'), internalSender, 'internal');
    expect(r).toMatchObject({ ok: false, error: { code: 'in_progress' } });
    expect(Object.keys((await app2.jobs.all()).jobs)).toHaveLength(0);
  });

  it('jobs.create is idempotent by idempotency key across popup re-opens (new request ids)', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const one = await call(app, 'jobs.create', swapCreate('idem_c_0000000000001', fx.now() + 30_000));
    const two = await call(app, 'jobs.create', swapCreate('idem_c_0000000000001', fx.now() + 30_000));
    expect(two.job.id).toBe(one.job.id);
    expect(two.created).toBe(false);
  });
});

describe('no re-sign / no re-submit across service-worker restart', () => {
  it('pending job survives a restart, keeps its hash, and the web app is refused a second signature', async () => {
    const fx = makeEnv();
    let app = makeApp(fx);
    const { jobId, token } = await confirmedJob(app, fx.now());
    // web app fetches the transaction (user signs in their wallet) and reports the hash
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external')).toMatchObject({ ok: true });
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true, data: { state: 'submitted', duplicate: false } });

    app = makeApp(fx); // SW killed and restarted
    await app.boot();
    const list = await call(app, 'jobs.list');
    expect(list[0].job).toMatchObject({ id: jobId, state: 'submitted', txHash: HASH });
    expect(fx.alarms.has('omega.poll')).toBe(true);

    // the web app tab reloads and asks again: refused, so the wallet is never prompted twice
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'conflict' } });
    // a retrying report with the same hash is a no-op; a different hash is refused
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: true, data: { duplicate: true } });
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH2, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'conflict' } });
    // the popup cannot mint a new handoff for a submitted job
    await expect(call(app, 'jobs.handoff', { jobId })).rejects.toMatchObject({ code: 'conflict' });
    // and cannot re-confirm it
    await expect(call(app, 'jobs.event', { jobId, event: { type: 'OPEN_REVIEW' } })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('polling resumes after restart and moves submitted → confirming → finalized using read-only probes', async () => {
    const fx = makeEnv();
    const seen: string[] = [];
    let status: 'not_found' | 'soft' | 'finalized' = 'not_found';
    const probe = async (_c: number, h: `0x${string}`) => {
      seen.push(h);
      return status === 'not_found' ? { status } : { status, blockNumber: 123n };
    };
    let app = makeApp(fx, { probe });
    const { jobId, token } = await confirmedJob(app, fx.now());
    await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external');
    expect(await app.pollNow()).toBe(1);
    app = makeApp(fx, { probe });
    status = 'soft';
    await app.onAlarm('omega.poll');
    expect((await app.jobs.get(jobId)).state).toBe('confirming');
    status = 'finalized';
    await app.onAlarm('omega.poll');
    const j = await app.jobs.get(jobId);
    expect(j.state).toBe('finalized');
    expect(j.confirmedBlock).toBe('123');
    expect(fx.alarms.has('omega.poll')).toBe(false);
    expect(new Set(seen)).toEqual(new Set([HASH]));
  });

  it('handoff tokens are single-purpose: wrong token, expired quote and unconfirmed jobs are refused', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { jobId, token } = await confirmedJob(app, fx.now());
    expect(await app.handle(msg('handoff.get', { jobId, token: '0'.repeat(32) }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    fx.advance(31_000);
    expect(await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'expired' } });
    const { job } = await call(app, 'jobs.create', swapCreate('idem_d_0000000000001', fx.now() + 30_000));
    await expect(call(app, 'jobs.handoff', { jobId: job.id })).rejects.toMatchObject({ code: 'conflict' });
    // content scripts can never reach the handoff
    expect(await app.handle(msg('handoff.get', { jobId, token }), contentSender('https://app.uniswap.org'), 'content')).toMatchObject({ ok: false });
  });

  it('a stale review digest is refused (material changed → re-review)', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { job } = await call(app, 'jobs.create', swapCreate('idem_e_0000000000001', fx.now() + 30_000));
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
    await expect(call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: 'm1:0:0000000000000000' } })).rejects.toMatchObject({ code: 'conflict' });
    fx.advance(30_001);
    const { digest } = await call(app, 'jobs.create', swapCreate('idem_e_0000000000001', 0));
    await expect(call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } })).rejects.toMatchObject({ code: 'expired' });
  });
});
