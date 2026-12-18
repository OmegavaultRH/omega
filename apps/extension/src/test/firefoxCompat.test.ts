import { describe, expect, it } from 'vitest';
import { matchPattern } from '../shared/matchPattern.ts';
import { classifyContent } from '../shared/sender.ts';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';

describe('Firefox build differences', () => {
  it('match patterns: Chromium keeps the port, Firefox drops it (its patterns cannot carry one)', () => {
    expect(matchPattern('https://app.example.org', false)).toBe('https://app.example.org/*');
    expect(matchPattern('https://app.example.org', true)).toBe('https://app.example.org/*');
    expect(matchPattern('http://127.0.0.1:4417', false)).toBe('http://127.0.0.1:4417/*');
    expect(matchPattern('http://127.0.0.1:4417', true)).toBe('http://127.0.0.1/*');
    expect(matchPattern('https://[::1]:8443', true)).toBe('https://[::1]/*');
  });

  it('the same host on another port is still refused on the content channel (exact origin check)', () => {
    const granted = new Set(['http://127.0.0.1:4417']);
    const base = { id: 'ext', frameId: 0, tab: { id: 3 } };
    expect(classifyContent({ ...base, url: 'http://127.0.0.1:4417/dapp' }, 'ext', granted, true)).toMatchObject({ kind: 'content' });
    expect(classifyContent({ ...base, url: 'http://127.0.0.1:4418/dapp' }, 'ext', granted, true)).toMatchObject({ rejected: true, reason: 'origin not granted' });
  });

  it('without a handoff origin (Firefox has no externally_connectable) website signing is off and jobs.handoff refuses', async () => {
    const fx = makeEnv({ build: { flavour: 'prod', handoffOrigins: [], webAppUrl: 'https://app.omegavault.tech' } });
    const app = makeApp(fx);
    const s = (await call(app, 'state.get', {})) as { handoffAvailable: boolean };
    expect(s.handoffAvailable).toBe(false);
    await expect(call(app, 'jobs.handoff', { jobId: 'job_00000000000000000001' })).rejects.toMatchObject({ code: 'unavailable' });
  });
});
