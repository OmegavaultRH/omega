import { describe, expect, it } from 'vitest';
import { baseRpcOverride, extensionPagesCsp } from '../shared/csp.ts';

describe('extension pages CSP', () => {
  const csp = extensionPagesCsp();
  const connect = csp.split('; ').find((d) => d.startsWith('connect-src '))!.split(' ').slice(1);
  it('connects only to the RPCs, the keyless partner bridge APIs and the Omega API (creator token pictures)', () => {
    expect(connect).toEqual(["'self'", 'https://rpc.mainnet.chain.robinhood.com', 'https://rpc.testnet.chain.robinhood.com', 'https://ethereum-rpc.publicnode.com', 'https://ethereum-sepolia-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base-mainnet.g.alchemy.com', 'https://app.across.to', 'https://api.relay.link', 'https://api.omegavault.tech']);
  });
  it('Base: the public endpoint and the provider HOST only, never a URL with a key; a build-time provider URL must be https on that host', () => {
    expect(connect.filter((h) => /base/.test(h))).toEqual(['https://mainnet.base.org', 'https://base-mainnet.g.alchemy.com']);
    expect(connect.every((h) => h === "'self'" || new URL(h).pathname === '/')).toBe(true);
    expect(baseRpcOverride('https://base-mainnet.g.alchemy.com/v2/k')).toBe('https://base-mainnet.g.alchemy.com/v2/k');
    expect(baseRpcOverride(' https://base-mainnet.g.alchemy.com/v2/k ')).toBe('https://base-mainnet.g.alchemy.com/v2/k');
    expect(baseRpcOverride('http://base-mainnet.g.alchemy.com/v2/k')).toBeUndefined();
    expect(baseRpcOverride('https://base-mainnet.g.alchemy.com.evil.example/v2/k')).toBeUndefined();
    expect(baseRpcOverride('https://user:pw@base-mainnet.g.alchemy.com/v2/k')).toBeUndefined();
    expect(baseRpcOverride('https://base-mainnet.g.alchemy.com:8443/v2/k')).toBeUndefined();
    expect(baseRpcOverride('https://evil.example/v2/k')).toBeUndefined();
    expect(baseRpcOverride('not a url')).toBeUndefined();
    expect(baseRpcOverride(undefined)).toBeUndefined();
    expect(baseRpcOverride('')).toBeUndefined();
  });
  it('images: only the extension itself (shipped token logos) and data: URLs (creator pictures, generated SVGs)', () => {
    const img = csp.split('; ').filter((d) => d.startsWith('img-src '));
    expect(img).toEqual(["img-src 'self' data:"]);
    expect(csp).not.toMatch(/img-src[^;]*(https?:|\*|blob:)/);
  });
  it('a dev build can add a local Omega API origin; release builds never contain one', () => {
    expect(extensionPagesCsp(['http://127.0.0.1:4317'])).toContain('http://127.0.0.1:4317');
    expect(csp).not.toMatch(/127\.0\.0\.1|localhost/);
  });
  it('keeps scripts local and blocks framing, objects and forms', () => {
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-eval|unsafe-inline|127\.0\.0\.1|localhost|walletconnect/);
  });
  it('adds the WalletConnect relay and Verify hosts only when asked (a project id was supplied)', () => {
    const wc = extensionPagesCsp([], { walletConnect: true });
    expect(wc).toContain('wss://relay.walletconnect.org');
    expect(wc).toContain('https://verify.walletconnect.org');
    expect(wc).not.toContain('pulse.walletconnect');
  });
});
