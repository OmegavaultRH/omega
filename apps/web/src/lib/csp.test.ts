import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildCsp, hostCsp, productionHostCsp } from '../../csp.config.ts';

const connect = (csp: string) => csp.split('; ').find((d) => d.startsWith('connect-src '))!.split(' ').slice(1);

describe('CSP (threat model G-W1, G-W2)', () => {
  it('production connect-src has no local endpoints', () => {
    const c = connect(buildCsp('production'));
    expect(c).toEqual(["'self'", 'https://rpc.mainnet.chain.robinhood.com', 'https://rpc.testnet.chain.robinhood.com', 'https://ethereum-rpc.publicnode.com', 'https://ethereum-sepolia-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base-mainnet.g.alchemy.com', 'https://app.across.to', 'https://api.relay.link', 'https://aggregator-api.kyberswap.com', 'https://api.paraswap.io', 'https://hoodlock.tech', 'https://robinhoodchain.blockscout.com', 'https://arb1.arbitrum.io']);
    expect(buildCsp('production')).not.toMatch(/127\.0\.0\.1|localhost|:8545|:3500/);
  });
  it('dev and devnet builds add anvil :8545 and the API :3500', () => {
    for (const mode of ['development', 'devnet']) expect(connect(buildCsp(mode))).toEqual(expect.arrayContaining(['http://127.0.0.1:8545', 'http://localhost:8545', 'http://127.0.0.1:3500', 'http://localhost:3500']));
  });
  it('the devnet privacy relayer (:3502) and prover/ASP (:3503) are reachable only from non-production builds', () => {
    expect(connect(buildCsp('devnet'))).toEqual(expect.arrayContaining(['http://127.0.0.1:3502', 'http://127.0.0.1:3503']));
    expect(buildCsp('production')).not.toMatch(/:3502|:3503/);
  });
  it('adds a configured API origin only when it is https', () => {
    expect(connect(buildCsp('production', 'https://api.example.test'))).toContain('https://api.example.test');
    expect(connect(buildCsp('production', 'http://api.example.test'))).not.toContain('http://api.example.test');
  });
  it('does not claim frame-ancestors from a meta tag (ignored by browsers; needs a host header)', () => {
    expect(buildCsp('production')).not.toContain('frame-ancestors');
    expect(buildCsp('production')).toContain("object-src 'none'");
  });
  it('adds WalletConnect hosts only when a project id is configured', () => {
    const off = buildCsp('production');
    expect(off).not.toMatch(/walletconnect|web3modal|reown|frame-src/);
    const on = buildCsp('production', undefined, { walletConnect: true });
    expect(connect(on)).toEqual(expect.arrayContaining(['wss://relay.walletconnect.org', 'https://rpc.walletconnect.org', 'https://api.web3modal.org']));
    expect(on).toContain('frame-src https://verify.walletconnect.org https://verify.walletconnect.com');
    expect(on).not.toMatch(/127\.0\.0\.1|localhost/);
  });
  it('the host header (vercel.json) is the production policy plus frame-ancestors, with no inline or eval\'d script', () => {
    const vercel = JSON.parse(readFileSync(new URL('../../../../infra/vercel/omega-app/vercel.json', import.meta.url), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] };
    const header = vercel.headers[0]!.headers.find((h) => h.key === 'Content-Security-Policy')!.value;
    // apps/web/.env.production decides WalletConnect (VITE_REOWN_PROJECT_ID), exactly as the production build does.
    const prodEnv = Object.fromEntries(readFileSync(new URL('../../.env.production', import.meta.url), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const wc = /^[0-9a-f]{32}$/i.test(prodEnv.VITE_REOWN_PROJECT_ID ?? '');
    expect(header).toBe(productionHostCsp(prodEnv));
    const dir = (n: string) => header.split('; ').find((d) => d.startsWith(`${n} `));
    expect(dir('script-src')).toBe("script-src 'self' 'wasm-unsafe-eval'");
    expect(header).not.toMatch(/'unsafe-eval'/);
    expect(dir('script-src')).not.toMatch(/unsafe-inline|data:|blob:|\*/);
    expect(dir('frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(dir('object-src')).toBe("object-src 'none'");
    expect(dir('base-uri')).toBe("base-uri 'none'");
    // connect-src is exactly what the meta tag of a production build allows (the built page enforces both).
    expect(dir('connect-src')).toBe(`connect-src ${connect(buildCsp('production', 'https://api.omegavault.tech', { walletConnect: wc, ceremony: ['https://relay.omegavault.tech', 'https://relay-base.omegavault.tech'] })).join(' ')}`);
    expect(header).not.toMatch(/127\.0\.0\.1|localhost/);
    expect(hostCsp('production', undefined, { walletConnect: true })).toContain('wss://relay.walletconnect.org');
  });
});

describe('host security headers (infra/vercel/*/vercel.json)', () => {
  it.each(['omega', 'omega-app', 'omega-docs'])('%s: HSTS with preload, resources same-origin only', (site) => {
    const vercel = JSON.parse(readFileSync(new URL(`../../../../infra/vercel/${site}/vercel.json`, import.meta.url), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] };
    const h = (k: string) => vercel.headers[0]!.headers.find((x) => x.key === k)?.value;
    expect(h('Strict-Transport-Security')).toBe('max-age=63072000; includeSubDomains; preload');
    expect(h('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(h('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(h('X-Frame-Options')).toBe('DENY');
    // Only features browsers know: an unknown one (interest-cohort, removed from Chrome) logs a console error on every page.
    const features = (h('Permissions-Policy') ?? '').split(',').map((d) => d.trim().split('=')[0]);
    expect(features.length).toBeGreaterThan(0);
    for (const f of features) expect(['camera', 'microphone', 'geolocation', 'payment', 'usb']).toContain(f);
  });
});

describe('Base RPC (multichain, live on Base)', () => {
  it('is reachable from production builds and the host header, and it is the RPC the app reads Base from', async () => {
    const { buildCsp, productionHostCsp, BASE_RPCS } = await import('../../csp.config.ts');
    const { BASE_MAINNET } = await import('@omega/chain');
    expect([...BASE_RPCS]).toEqual([...BASE_MAINNET.rpcUrls]);
    for (const p of [buildCsp('production'), buildCsp('devnet'), productionHostCsp()]) expect(connect(p)).toContain('https://mainnet.base.org');
    for (const p of [buildCsp('production'), productionHostCsp()]) expect(connect(p)).toContain('https://base-mainnet.g.alchemy.com');
  });
});
