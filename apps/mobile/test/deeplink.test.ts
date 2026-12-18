import { describe, expect, it } from 'vitest';
import { parseDeepLink, StateRegistry, looksSecret } from '../src/lib/deeplink';

const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const OFFER = `omega-pair:v1?c=4663&v=0x${'ab'.repeat(20)}&s=${'1'.repeat(32)}&ch=${'2'.repeat(64)}&e=1900000000&a=${'3'.repeat(16)}`;

describe('deep link parser — accepted', () => {
  it('open tab', () => expect(parseDeepLink('omega://open/security')).toEqual({ ok: true, link: { kind: 'open', tab: 'security' } }));
  it('scheme is case-insensitive, host normalized', () => expect(parseDeepLink('OMEGA://OPEN/core')).toMatchObject({ ok: true }));
  it('activity job id', () => expect(parseDeepLink('omega://activity/job_12345678')).toMatchObject({ ok: true, link: { kind: 'activity', jobId: 'job_12345678' } }));
  it('pair offer (public data only)', () => expect(parseDeepLink(`omega://pair?o=${encodeURIComponent(OFFER)}`)).toMatchObject({ ok: true, link: { kind: 'pair', offer: OFFER } }));
  it('watch address defaults to 4663', () => expect(parseDeepLink(`omega://watch?address=0x${'a'.repeat(40)}`)).toMatchObject({ ok: true, link: { kind: 'watch', chainId: 4663 } }));
  it('wallet callback', () => expect(parseDeepLink(`omega://callback/wallet?state=${'a'.repeat(32)}&result=approved&chain=4663`)).toMatchObject({ ok: true, link: { kind: 'wallet_callback' } }));
  it('universal link only for a verified host', () => {
    expect(parseDeepLink('https://app.omega.test/app/open/core', { verifiedHosts: ['app.omega.test'] })).toMatchObject({ ok: true });
    expect(parseDeepLink('https://app.omega.test/app/open/core')).toEqual({ ok: false, error: 'host' }); // default list is empty
  });
});

describe('deep link parser — open redirect', () => {
  for (const p of ['next', 'redirect', 'redirect_uri', 'url', 'returnTo', 'continue', 'callback', 'goto']) {
    it(`rejects ${p}=`, () => expect(parseDeepLink(`omega://open/core?${p}=https%3A%2F%2Fevil.example`)).toEqual({ ok: false, error: 'redirect_param' }));
  }
  it('rejects unknown params', () => expect(parseDeepLink('omega://open/core?foo=1')).toEqual({ ok: false, error: 'param' }));
  it('rejects duplicate params', () => expect(parseDeepLink(`omega://watch?address=0x${'a'.repeat(40)}&address=0x${'b'.repeat(40)}`)).toEqual({ ok: false, error: 'duplicate_param' }));
  it('rejects path traversal', () => {
    expect(parseDeepLink('omega://open/../profile')).toMatchObject({ ok: false });
    expect(parseDeepLink('omega://open//core')).toMatchObject({ ok: false });
    expect(parseDeepLink('omega://open%2Fcore')).toMatchObject({ ok: false });
  });
  it('rejects fragments', () => expect(parseDeepLink('omega://open/core#https://evil')).toEqual({ ok: false, error: 'fragment' }));
});

describe('deep link parser — spoofed origin', () => {
  const verifiedHosts = ['app.omega.test'];
  it('other scheme', () => {
    for (const l of ['javascript://open/core', 'http://app.omega.test/app/open/core', 'omegax://open/core', 'intent://open/core', 'file:///open/core']) expect(parseDeepLink(l, { verifiedHosts })).toMatchObject({ ok: false });
  });
  it('lookalike and suffix hosts', () => {
    for (const l of ['https://app.omega.test.evil.example/app/open/core', 'https://evil.example/app.omega.test/app/open/core', 'https://app-omega.test/app/open/core', 'https://аpp.omega.test/app/open/core'])
      expect(parseDeepLink(l, { verifiedHosts })).toMatchObject({ ok: false });
  });
  it('userinfo disguise', () => {
    expect(parseDeepLink('https://app.omega.test@evil.example/app/open/core', { verifiedHosts })).toEqual({ ok: false, error: 'userinfo' });
    expect(parseDeepLink('omega://evil.example@open/core')).toEqual({ ok: false, error: 'userinfo' });
  });
  it('ports, backslashes, whitespace, bidi', () => {
    expect(parseDeepLink('https://app.omega.test:8443/app/open/core', { verifiedHosts })).toEqual({ ok: false, error: 'port' });
    expect(parseDeepLink('omega://open\\core')).toMatchObject({ ok: false });
    expect(parseDeepLink(' omega://open/core')).toMatchObject({ ok: false });
    expect(parseDeepLink('omega://open/core‮')).toMatchObject({ ok: false });
  });
  it('missing // is malformed', () => expect(parseDeepLink('omega:open/core')).toEqual({ ok: false, error: 'malformed' }));
  it('oversize', () => expect(parseDeepLink(`omega://open/core?x=${'a'.repeat(3000)}`)).toEqual({ ok: false, error: 'too_long' }));
});

describe('deep link parser — no secrets in links', () => {
  it('rejects a private key', () => expect(parseDeepLink(`omega://watch?address=0x${'a'.repeat(40)}&chain=4663&x=0x${'f'.repeat(64)}`)).toMatchObject({ ok: false }));
  it('rejects seed words', () => expect(looksSecret('abandon ability able about above absent absorb abstract absurd abuse access accident')).toBe(true));
  it('rejects named secrets', () => expect(parseDeepLink('omega://open/core?seed=abc')).toMatchObject({ ok: false }));
  it('pair link with an extra key param is rejected', () => expect(parseDeepLink(`omega://pair?o=${encodeURIComponent(OFFER)}&k=${'f'.repeat(64)}`)).toMatchObject({ ok: false }));
});

describe('wallet callback state binding (replay)', () => {
  const cb = (state: string, extra: Record<string, string> = {}) => {
    const q = new URLSearchParams({ state, result: 'approved', ...extra }).toString();
    const r = parseDeepLink(`omega://callback/wallet?${q}`);
    if (!r.ok || r.link.kind !== 'wallet_callback') throw new Error('parse');
    return r.link;
  };
  it('accepts once, then rejects replay', () => {
    const reg = new StateRegistry(rnd);
    const p = reg.issue({ intent: 'connect', chainId: 4663 }, 1_000);
    expect(reg.consume(cb(p.state), 2_000)).toMatchObject({ ok: true });
    expect(reg.consume(cb(p.state), 3_000)).toEqual({ ok: false, error: 'used_state' });
  });
  it('rejects unknown (forged) state', () => {
    const reg = new StateRegistry(rnd);
    expect(reg.consume(cb('a'.repeat(32)), 0)).toEqual({ ok: false, error: 'unknown_state' });
  });
  it('rejects expired state and cannot be retried', () => {
    const reg = new StateRegistry(rnd, 1_000);
    const p = reg.issue({ intent: 'connect', chainId: 4663 }, 0);
    expect(reg.consume(cb(p.state), 5_000)).toEqual({ ok: false, error: 'expired' });
    expect(reg.consume(cb(p.state), 5_001)).toEqual({ ok: false, error: 'used_state' });
  });
  it('rejects chain or account mix-ups', () => {
    const reg = new StateRegistry(rnd);
    const p = reg.issue({ intent: 'sign', chainId: 4663, account: `0x${'1'.repeat(40)}` }, 0);
    expect(reg.consume(cb(p.state, { chain: '1' }), 1)).toEqual({ ok: false, error: 'chain_mismatch' });
    const q = reg.issue({ intent: 'sign', chainId: 4663, account: `0x${'1'.repeat(40)}` }, 0);
    expect(reg.consume(cb(q.state, { account: `0x${'2'.repeat(40)}` }), 1)).toEqual({ ok: false, error: 'account_mismatch' });
  });
});

import { redirectForSystemUrl } from '../src/lib/linkRouting';
describe('system URL → internal route', () => {
  it('maps allowlisted links', () => {
    expect(redirectForSystemUrl('omega://open/security')).toBe('/security');
    expect(redirectForSystemUrl('omega://open/core')).toBe('/');
    expect(redirectForSystemUrl(`omega://watch?address=0x${'a'.repeat(40)}`)).toBe(`/connect?address=0x${'a'.repeat(40)}&chain=4663`);
  });
  it('never opens internal screens directly', () => {
    for (const u of ['omega://wipe', 'omega://profile', 'omega://vault/create', 'omega://diagnostics?share=1', 'exp://192.168.0.1:8081/--/wipe'])
      expect(redirectForSystemUrl(u)).toMatch(/^\/link-rejected\?reason=/);
  });
});
