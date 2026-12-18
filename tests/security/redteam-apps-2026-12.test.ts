/**
 * Red team 2026-12: marketing site regressions.
 *  - MKT-01 a malformed URL fragment (`/trust#%E0%A4%A`) threw URIError in an effect and blanked the page (confirmed
 *    on production 2026-12-15);
 *  - MKT-02 the static site shipped without a script-src CSP.
 */
import { describe, expect, it } from 'vitest';
import { hashToId } from '../../apps/marketing/src/lib/hash.ts';
import { marketingCsp } from '../../apps/marketing/vite.config.ts';

describe('MKT-01 malformed fragments', () => {
  it('never throws and returns "" for undecodable fragments', () => {
    for (const h of ['#%E0%A4%A', '#%', '#%zz', '%E0']) expect(hashToId(h)).toBe('');
    expect(hashToId('#how-it-works')).toBe('how-it-works');
    expect(hashToId('#caf%C3%A9')).toBe('café');
  });
});

describe('MKT-02 marketing CSP', () => {
  it('production: scripts from self only, API origin only when https, no local endpoints', () => {
    const p = marketingCsp('production', 'https://api.omegavault.tech/v1');
    expect(p).toContain("script-src 'self'");
    expect(p).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(p).toContain("connect-src 'self' https://api.omegavault.tech;");
    expect(p).toContain("base-uri 'none'");
    expect(p).toContain("object-src 'none'");
    expect(marketingCsp('production', 'http://127.0.0.1:3500/v1')).toContain("connect-src 'self';");
    expect(marketingCsp('production', 'javascript:alert(1)')).toContain("connect-src 'self';");
    expect(marketingCsp('production', 'https://x.example/v1"; script-src *')).not.toContain('script-src *');
  });
});
