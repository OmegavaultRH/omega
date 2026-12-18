import { describe, expect, it } from 'vitest';
import { checkOrigin, decodePunycodeLabel, editDistance, skeleton } from '../shared/phishing.ts';

const codes = (o: string) => checkOrigin(o).map((f) => f.code);

describe('origin heuristics', () => {
  it('passes known origins without findings', () => {
    expect(codes('https://app.uniswap.org')).toEqual([]);
    expect(codes('https://robinhoodchain.blockscout.com')).toEqual([]);
    expect(codes('https://example.com')).toEqual([]);
  });
  it('flags typosquats and confusable spellings', () => {
    expect(codes('https://app.uniswep.org')).toContain('lookalike');
    expect(codes('https://app.unisvvap.org')).toContain('lookalike');
    expect(codes('https://rnetamask.io')).toContain('lookalike');
    expect(codes('https://robinh00d.com')).toContain('lookalike');
    expect(codes('https://uniswap-org.app')).toContain('lookalike');
    expect(codes('https://opensae.io')).toContain('lookalike');
  });
  it('flags punycode homographs and shows the decoded form', () => {
    expect(decodePunycodeLabel('xn--80ak6aa92e')).toBe('аррӏе');
    const f = checkOrigin('https://app.xn--uniswp-7nf.org');
    expect(f.map((x) => x.code)).toContain('punycode');
    expect(f.map((x) => x.code)).toContain('lookalike');
    expect(f.find((x) => x.code === 'punycode')!.message).toContain('app.uniswаp.org');
    expect(f.find((x) => x.code === 'punycode')!.message).toContain('app.xn--uniswp-7nf.org');
  });
  it('flags brand-in-subdomain, http and IP hosts', () => {
    expect(codes('https://uniswap.org.claim-rewards.xyz')).toContain('brand_in_subdomain');
    expect(codes('http://app.uniswap.org')).toContain('insecure_http');
    expect(codes('https://192.168.1.4')).toContain('ip_host');
    expect(codes('http://localhost:5173')).toEqual([]);
  });
  it('helpers', () => {
    expect(editDistance('uniswap', 'unsiwap')).toBe(1);
    expect(skeleton('rnetarnask')).toBe('metamask');
  });
});
