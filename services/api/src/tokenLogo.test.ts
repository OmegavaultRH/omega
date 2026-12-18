/**
 * /v1/token-logo: SSRF, size, time and format limits, re-encoding, lookalike refusal, caching, HTTP contract.
 * All network traffic stays on 127.0.0.1 (a local fixture server reached under fake host names through an injected
 * resolver). Nothing touches a real chain: launchpad reads come from a fake contract reader.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { openDb } from '@omega/indexer';
import { verifiedToken } from '@omega/tokens/list';
import { pngChunkTypes } from '@omega/tokens/normalize';
import { createApiServer } from './server.ts';
import { FetchLimitError, isOfficialOmega, isPublicAddress, limitedFetch, PONS_FACTORIES, readLaunchpadMetadata, resolveLogoUrl, TOKEN_LOGO_DEFAULTS, TokenLogoBusyError, TokenLogoService, type ContractReader } from './tokenLogo.ts';

// ------------------------------------------------------------------ fixture HTTP server (127.0.0.1 only)
let fx: Server;
let port = 0;
const hits: string[] = [];
const TRACKER = 'TRACKER-5a1e';
let exifJpeg: Buffer;
let bigPng: Buffer;
let usdgCopy: Buffer;
beforeAll(async () => {
  exifJpeg = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#4a9' } }).withExif({ IFD0: { Copyright: TRACKER, Artist: TRACKER } }).jpeg().toBuffer();
  bigPng = Buffer.concat([await sharp({ create: { width: 16, height: 16, channels: 3, background: '#000' } }).png().toBuffer(), Buffer.alloc(3 * 1024 * 1024)]);
  const usdg = verifiedToken(4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168')!;
  usdgCopy = await sharp(readFileSync(new URL(`../../../packages/tokens/logos/${usdg.file}`, import.meta.url))).resize(300, 300).flatten({ background: '#fff' }).jpeg({ quality: 70 }).toBuffer();
  fx = createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    const u = req.url ?? '/';
    if (u === '/exif.jpg') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(exifJpeg);
    if (u === '/ipfs/bafkreigoodgoodgoodgoodgoodgoodgoodgoodgoodgood') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(exifJpeg);
    if (u === '/svg') return res.writeHead(200, { 'content-type': 'image/png' }).end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    if (u === '/html') return res.writeHead(200, { 'content-type': 'image/png' }).end('<!doctype html><img src=x onerror=alert(1)>');
    if (u === '/big-declared') return res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(bigPng.length) }).end(bigPng);
    if (u === '/big-chunked') {
      res.writeHead(200, { 'content-type': 'image/png' });
      let sent = 0;
      const t = setInterval(() => {
        if (sent > 4 * 1024 * 1024 || res.destroyed) return clearInterval(t), res.end();
        res.write(Buffer.alloc(256 * 1024));
        sent += 256 * 1024;
      }, 2);
      return;
    }
    if (u === '/hang') return; // never answers
    if (u === '/slow-body') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(Buffer.alloc(10));
      return; // never ends
    }
    if (u === '/usdg-copy.jpg') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(usdgCopy);
    if (u === '/redirect-good') return res.writeHead(302, { location: `http://logo.test:${port}/exif.jpg` }).end();
    if (u === '/redirect-private') return res.writeHead(302, { location: `http://internal.test:${port}/exif.jpg` }).end();
    if (u === '/redirect-metadata') return res.writeHead(301, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (u === '/loop') return res.writeHead(302, { location: '/loop' }).end();
    if (u === '/404') return res.writeHead(404).end();
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => fx.listen(0, '127.0.0.1', () => r()));
  port = (fx.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => fx.close(() => r())));

/** Fake DNS: logo.test → the fixture (treated as "public" by the test policy), internal.test → 10.0.0.7, mixed → both. */
const resolve = async (h: string) => ({ 'logo.test': ['127.0.0.1'], 'ipfs.test': ['127.0.0.1'], 'internal.test': ['10.0.0.7'], 'mixed.test': ['127.0.0.1', '192.168.1.20'], 'v6local.test': ['::1'] })[h] ?? [];
const testAllow = (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip);
const fetchOpts = { maxBytes: 2 * 1024 * 1024, timeoutMs: 1_500, maxRedirects: 3, resolve, allowAddress: testAllow, insecureHttpForTests: true };
const url = (p: string, host = 'logo.test') => new URL(`http://${host}:${port}${p}`);
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof FetchLimitError ? e.code : `other:${(e as Error).message}`));

describe('address policy (SSRF)', () => {
  it('only globally routable unicast addresses pass', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '104.16.0.1', '2606:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.18.0.1', '240.0.0.1', '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:a00:1::', '2001:db8::1', '2001::1', 'not-an-ip', '']) expect(isPublicAddress(ip), ip).toBe(false);
  });
});

describe('logo URL policy', () => {
  const g = 'https://ipfs.io';
  it('maps ipfs:// through the one configured https gateway', () => {
    expect(resolveLogoUrl('ipfs://bafkreif7k6vl5ls52l45iq7pnveohsaul7qhwg4xqpaff72cn4urq5x66q', g)?.toString()).toBe('https://ipfs.io/ipfs/bafkreif7k6vl5ls52l45iq7pnveohsaul7qhwg4xqpaff72cn4urq5x66q');
    expect(resolveLogoUrl('ipfs://ipfs/QmWFttPtGCiBaZf3n87sH9YA4c89BErkhBqysExhgWrMn3/logo.png', g)?.toString()).toBe('https://ipfs.io/ipfs/QmWFttPtGCiBaZf3n87sH9YA4c89BErkhBqysExhgWrMn3/logo.png');
    expect(resolveLogoUrl('ipfs://bafkreif7k6vl5ls52l45iq7pnveohsaul7qhwg4xqpaff72cn4urq5x66q/../../etc', g)).toBeNull();
    expect(resolveLogoUrl('ipfs://short', g)).toBeNull();
  });
  it('accepts plain https on the default port and refuses everything else', () => {
    expect(resolveLogoUrl('https://gmgn.ai/external-res/79355ac05d3dfdd3b402a0d6ad558e9b_v2l.webp', g)?.hostname).toBe('gmgn.ai');
    for (const bad of ['http://example.com/a.png', 'https://user:pw@example.com/a.png', 'https://example.com:8443/a.png', 'https://127.0.0.1/a.png', 'https://[::1]/a.png', 'https://169.254.169.254/latest', 'https://localhost/a.png', 'https://printer.local/a.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', 'file:///etc/passwd', 'ftp://x/y', 'ar://abc', '/relative.png', `https://example.com/${'a'.repeat(600)}`, 'https://exa mple.com/a.png', 'https://example.com/\u0000.png', '']) expect(resolveLogoUrl(bad, g), bad).toBeNull();
  });
});

describe('limitedFetch', () => {
  it('downloads within limits', async () => {
    const r = await limitedFetch(url('/exif.jpg'), fetchOpts);
    expect(r.body.equals(exifJpeg)).toBe(true);
  });
  it('refuses non-public DNS answers, including one private answer among public ones, and literal private IPs', async () => {
    expect(await code(limitedFetch(url('/exif.jpg', 'internal.test'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(url('/exif.jpg', 'mixed.test'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(url('/exif.jpg', 'v6local.test'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(url('/exif.jpg', 'nxdomain.test'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(new URL('http://10.0.0.1/x'), fetchOpts))).toBe('blocked_address');
  });
  it('re-checks every redirect hop: public→private and → cloud metadata are refused; loops stop', async () => {
    expect(await code(limitedFetch(url('/redirect-good'), fetchOpts))).toBe('ok');
    expect(await code(limitedFetch(url('/redirect-private'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(url('/redirect-metadata'), fetchOpts))).toBe('blocked_address');
    expect(await code(limitedFetch(url('/loop'), fetchOpts))).toBe('too_many_redirects');
  });
  it('enforces the size cap from Content-Length and while streaming', async () => {
    expect(await code(limitedFetch(url('/big-declared'), fetchOpts))).toBe('too_large');
    expect(await code(limitedFetch(url('/big-chunked'), fetchOpts))).toBe('too_large');
  });
  it('enforces a total timeout (no answer, or a body that never ends)', async () => {
    const t0 = Date.now();
    expect(await code(limitedFetch(url('/hang'), { ...fetchOpts, timeoutMs: 400 }))).toBe('timeout');
    expect(await code(limitedFetch(url('/slow-body'), { ...fetchOpts, timeoutMs: 400 }))).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
  it('default policy (production): https only, port 443 only, loopback refused', async () => {
    expect(await code(limitedFetch(new URL('http://example.com/a.png'), { maxBytes: 1, timeoutMs: 500, maxRedirects: 0 }))).toBe('bad_url');
    expect(await code(limitedFetch(new URL('https://example.com:8443/a.png'), { maxBytes: 1, timeoutMs: 500, maxRedirects: 0 }))).toBe('bad_url');
    expect(await code(limitedFetch(new URL('https://localhost/a.png'), { maxBytes: 1, timeoutMs: 2_000, maxRedirects: 0 }))).toBe('blocked_address');
    expect(await code(limitedFetch(new URL('https://127.0.0.1/a.png'), { maxBytes: 1, timeoutMs: 500, maxRedirects: 0 }))).toBe('blocked_address');
  });
});

// ------------------------------------------------------------------ fake chain
const TOK = {
  v3Good: '0x98f6d4e73659b91b5244e2b26b0942689664417b',
  v2Https: '0x367d607938ee890794551663ad76ce4e9f97c15b',
  v1: '0x39dbed3a2bd333467115de45665cc57f813c4571',
  svg: '0x00000000000000000000000000000000000a0001',
  fake: '0x00000000000000000000000000000000000a0002',
  imageCopy: '0x00000000000000000000000000000000000a0003',
  notLaunch: '0x00000000000000000000000000000000000a0004',
  noLogo: '0x00000000000000000000000000000000000a0005',
  big: '0x00000000000000000000000000000000000a0006',
  privateLogo: '0x00000000000000000000000000000000000a0007',
} as const satisfies Record<string, `0x${string}`>;
const META: Record<string, { factory: 'v3' | 'v2' | 'v1'; logo: string; name: string; symbol: string }> = {
  [TOK.v3Good]: { factory: 'v3', logo: 'ipfs://bafkreigoodgoodgoodgoodgoodgoodgoodgoodgoodgood', name: 'Neovau', symbol: 'NEOVAU' },
  [TOK.v2Https]: { factory: 'v2', logo: 'https://logo.test/exif.jpg', name: 'Elonhouse', symbol: 'Elonhouse' },
  [TOK.v1]: { factory: 'v1', logo: 'https://logo.test/exif.jpg', name: 'Frogs', symbol: 'FROG' },
  [TOK.svg]: { factory: 'v3', logo: 'https://logo.test/svg', name: 'Scripty', symbol: 'SCRIPT' },
  [TOK.fake]: { factory: 'v3', logo: 'https://logo.test/exif.jpg', name: 'Global Dollar', symbol: 'UЅDG' },
  [TOK.imageCopy]: { factory: 'v2', logo: 'https://logo.test/usdg-copy.jpg', name: 'Totally New', symbol: 'TNEW' },
  [TOK.noLogo]: { factory: 'v3', logo: '', name: 'Plain', symbol: 'PLAIN' },
  [TOK.big]: { factory: 'v3', logo: 'https://logo.test/big-declared', name: 'Big', symbol: 'BIG' },
  [TOK.privateLogo]: { factory: 'v3', logo: 'https://internal.test/exif.jpg', name: 'Sneaky', symbol: 'SNEAK' },
};
let reads = 0;
const reader: ContractReader = {
  readContract: (async (a: { address: string; functionName: string; args?: readonly unknown[] }) => {
    reads++;
    const addr = a.address.toLowerCase();
    if (a.functionName === 'getLaunchedToken') {
      const tok = String(a.args?.[0]).toLowerCase();
      const m = META[tok];
      const v2ids: Record<string, 'v3' | 'v2'> = { [PONS_FACTORIES.v2Struct[0].address]: 'v3', [PONS_FACTORIES.v2Struct[1].address]: 'v2' };
      const isV1 = PONS_FACTORIES.v1Struct.some((f) => f.address === addr);
      const exists = !!m && (isV1 ? m.factory === 'v1' && addr === PONS_FACTORIES.v1Struct[1].address : v2ids[addr] === m.factory);
      return { token: exists ? tok : '0x0000000000000000000000000000000000000000', exists };
    }
    const m = META[addr];
    if (!m) throw new Error('revert');
    if (a.functionName === 'getTokenInfo') return [addr, m.logo, 'desc', {}];
    if (a.functionName === 'logo') return m.logo;
    if (a.functionName === 'name') return m.name;
    if (a.functionName === 'symbol') return m.symbol;
    throw new Error('revert');
  }) as unknown as ContractReader['readContract'],
};
const fixedFetch = { resolve, allowAddress: testAllow, insecureHttpForTests: true };
/** Production URL policy first (https/ipfs only), then point the fake https hosts at the local http fixture. */
const testResolveUrl = (raw: string, gateway: string) => {
  const u = resolveLogoUrl(raw, gateway);
  return u && /^(logo|ipfs|internal)\.test$/.test(u.hostname) ? new URL(`http://${u.hostname}:${port}${u.pathname}`) : u;
};
const svc = (extra: Partial<ConstructorParameters<typeof TokenLogoService>[0]> = {}) => new TokenLogoService({ readers: { 4663: reader }, sharp, ipfsGateway: 'https://ipfs.test', timeoutMs: 1_500, fetchOptions: fixedFetch, resolveUrl: testResolveUrl, ...extra });

describe('launchpad metadata', () => {
  it('reads Pons v3/v2 getTokenInfo and v1 logo(), only for launches confirmed by the factory', async () => {
    expect((await readLaunchpadMetadata(reader, TOK.v3Good))?.launchpad).toBe('pons-v3');
    expect((await readLaunchpadMetadata(reader, TOK.v2Https))?.launchpad).toBe('pons-v2');
    expect((await readLaunchpadMetadata(reader, TOK.v1))?.launchpad).toBe('pons-v1-legacy');
    expect(await readLaunchpadMetadata(reader, TOK.notLaunch)).toBeNull();
  });
});

describe('TokenLogoService', () => {
  it('returns a re-encoded 128×128 PNG: EXIF and every input byte of metadata stripped', async () => {
    const s = svc();
    const r = await s.get(4663, TOK.v3Good);
    expect(r.kind).toBe('image');
    if (r.kind !== 'image') return;
    const m = await sharp(r.png).metadata();
    expect([m.format, m.width, m.height]).toEqual(['png', 128, 128]);
    expect(m.exif).toBeUndefined();
    expect(r.png.includes(Buffer.from(TRACKER))).toBe(false);
    expect(pngChunkTypes(r.png).every((c) => ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(c))).toBe(true);
    expect(hits.some((h) => h.includes('/ipfs/bafkreigood'))).toBe(true);
  });

  it('refuses SVG/HTML, oversized files and private hosts (as "no logo")', async () => {
    const s = svc();
    expect(await s.get(4663, TOK.svg)).toEqual({ kind: 'none', reason: 'bad_image' });
    expect(await s.get(4663, TOK.big)).toEqual({ kind: 'none', reason: 'fetch_failed' });
    expect(await s.get(4663, TOK.privateLogo)).toEqual({ kind: 'none', reason: 'fetch_failed' });
    expect(await s.get(4663, TOK.noLogo)).toEqual({ kind: 'none', reason: 'no_logo' });
    expect(await s.get(4663, TOK.notLaunch)).toEqual({ kind: 'none', reason: 'not_a_launch' });
    expect(await s.get(4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168')).toEqual({ kind: 'none', reason: 'verified_in_app' });
    expect(await s.get(1, TOK.v3Good)).toEqual({ kind: 'none', reason: 'unsupported_chain' });
  });

  it('refuses lookalikes by symbol before downloading, and by picture after re-encoding', async () => {
    const s = svc();
    const before = hits.length;
    expect(await s.get(4663, TOK.fake)).toEqual({ kind: 'lookalike', resembles: 'USDG', by: 'symbol' });
    expect(hits.length).toBe(before); // nothing was downloaded
    expect(await s.get(4663, TOK.imageCopy)).toEqual({ kind: 'lookalike', resembles: 'USDG', by: 'image' });
  });

  it('never flags the official $OMEGA (OMEGA_TOKEN) as a look-alike, by name or by picture', async () => {
    // The same launches, now named as the official token: refused for anyone else, served for the official address.
    const s = svc({ officialOmega: (c) => (c === 4663 ? TOK.fake : null) });
    expect((await s.get(4663, TOK.fake)).kind).not.toBe('lookalike');
    expect(isOfficialOmega(4663, TOK.fake.toUpperCase().replace('0X', '0x'), TOK.fake)).toBe(true);
    expect(isOfficialOmega(4663, TOK.fake, null)).toBe(false);
    expect(await svc().get(4663, TOK.fake)).toEqual({ kind: 'lookalike', resembles: 'USDG', by: 'symbol' });
  });

  it('caches answers and dedupes concurrent requests', async () => {
    const s = svc();
    reads = 0;
    const n0 = hits.length;
    const [a, b] = await Promise.all([s.get(4663, TOK.v2Https), s.get(4663, TOK.v2Https)]);
    expect(a).toBe(b);
    const readsAfter = reads;
    expect(await s.get(4663, TOK.v2Https.toUpperCase().replace('0X', '0x'))).toBe(a);
    expect(reads).toBe(readsAfter);
    expect(hits.length - n0).toBe(1);
    expect(s.cacheStats.entries).toBe(1);
  });

  it('expires the cache and bounds it by bytes', async () => {
    let now = 1_000;
    const s = svc({ now: () => now, positiveTtlMs: 10, cacheMaxBytes: 5_000 });
    await s.get(4663, TOK.v2Https);
    now += 50;
    const n0 = hits.length;
    await s.get(4663, TOK.v2Https);
    expect(hits.length - n0).toBe(1);
    expect(s.cacheStats.bytes).toBeLessThanOrEqual(5_000);
  });

  it('limits downloads in flight', async () => {
    META[TOK.noLogo] = { factory: 'v3', logo: 'https://logo.test/hang', name: 'Hang', symbol: 'HANG' };
    const s = svc({ timeoutMs: 600, maxInFlight: 1 });
    const first = s.get(4663, TOK.noLogo);
    await new Promise((r) => setTimeout(r, 50));
    await expect(s.get(4663, TOK.svg)).rejects.toBeInstanceOf(TokenLogoBusyError);
    expect(await first).toEqual({ kind: 'none', reason: 'fetch_failed' });
    META[TOK.noLogo] = { factory: 'v3', logo: '', name: 'Plain', symbol: 'PLAIN' };
  });
});

describe('TokenLogoService: RPC and per-host limits (red team L1, L2)', () => {
  const extra = (n: number) => `0x00000000000000000000000000000000000b${n.toString(16).padStart(4, '0')}` as `0x${string}`;

  it('metadata RPC calls draw on one global per-minute budget, charged per call; over budget → busy, not cached', async () => {
    let now = 1_000;
    reads = 0;
    const s = svc({ now: () => now, rpcCallsPerMinute: 10 });
    expect(await s.get(4663, extra(1))).toEqual({ kind: 'none', reason: 'not_a_launch' }); // 4 v2 + 3 v1 calls
    expect(reads).toBe(7);
    await expect(s.get(4663, extra(2))).rejects.toBeInstanceOf(TokenLogoBusyError); // 3 left, 7 needed
    expect(s.cacheStats.entries).toBe(1);
    now += 60_000; // refilled
    expect(await s.get(4663, extra(2))).toEqual({ kind: 'none', reason: 'not_a_launch' });
  });

  it('bounds metadata reads in flight', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const slow: ContractReader = { readContract: (async (a: Parameters<ContractReader['readContract']>[0]) => (await gate, reader.readContract(a))) as ContractReader['readContract'] };
    const s = svc({ readers: { 4663: slow }, metadataInFlight: 1 });
    const first = s.get(4663, extra(3));
    await new Promise((r) => setTimeout(r, 10));
    await expect(s.get(4663, extra(4))).rejects.toBeInstanceOf(TokenLogoBusyError);
    release();
    expect(await first).toEqual({ kind: 'none', reason: 'not_a_launch' });
    expect(s.cacheStats.metadataReadsInFlight).toBe(0);
  });

  it('caps downloads per logo host', async () => {
    META[extra(5)] = { factory: 'v3', logo: 'https://logo.test/hang', name: 'HangA', symbol: 'HANGA' };
    META[extra(6)] = { factory: 'v3', logo: 'https://logo.test/hang', name: 'HangB', symbol: 'HANGB' };
    const s = svc({ timeoutMs: 600, maxInFlight: 4, maxPerHost: 1 });
    const first = s.get(4663, extra(5));
    await new Promise((r) => setTimeout(r, 50));
    await expect(s.get(4663, extra(6))).rejects.toBeInstanceOf(TokenLogoBusyError);
    expect(await s.get(4663, TOK.v3Good)).toMatchObject({ kind: 'image' }); // another host (the ipfs gateway) still works
    expect(await first).toEqual({ kind: 'none', reason: 'fetch_failed' });
  });

  it('skips a logo host after repeated failures, until the failure entry expires; the ipfs gateway is never skipped', async () => {
    let now = 1_000;
    for (const n of [7, 8, 9]) META[extra(n)] = { factory: 'v3', logo: 'https://logo.test/404', name: `Miss${n}`, symbol: `MISS${n}` };
    META[extra(10)] = { factory: 'v3', logo: 'https://logo.test/exif.jpg', name: 'Fine', symbol: 'FINE' };
    const s = svc({ now: () => now, hostFailureThreshold: 2, hostFailureTtlMs: 60_000 });
    expect(await s.get(4663, extra(7))).toEqual({ kind: 'none', reason: 'fetch_failed' });
    expect(await s.get(4663, extra(8))).toEqual({ kind: 'none', reason: 'fetch_failed' });
    const n0 = hits.length;
    expect(await s.get(4663, extra(10))).toEqual({ kind: 'none', reason: 'fetch_failed' }); // skipped: no request
    expect(hits.length).toBe(n0);
    expect(s.cacheStats.hostsSkipped).toBe(1);
    now += 60_001 + TOKEN_LOGO_DEFAULTS.errorTtlMs;
    expect(await s.get(4663, extra(10))).toMatchObject({ kind: 'image' });
    expect(s.cacheStats.hostsSkipped).toBe(0);
    // Failures through the gateway do not block other ipfs logos.
    for (const n of [11, 12, 13]) META[extra(n)] = { factory: 'v3', logo: `ipfs://bafkreimissing${'x'.repeat(30)}${n}`, name: `Ipfs${n}`, symbol: `IPFS${n}` };
    for (const n of [11, 12, 13]) expect(await s.get(4663, extra(n))).toEqual({ kind: 'none', reason: 'fetch_failed' });
    expect(await s.get(4663, TOK.v3Good)).toMatchObject({ kind: 'image' });
  });
});

describe('GET /v1/token-logo/:chain/:address', () => {
  let api: Server;
  let base = '';
  beforeAll(async () => {
    api = createApiServer(openDb(':memory:'), { tokenLogos: svc(), log: () => {}, rateLimitBurst: 1000, rateLimitRps: 1000 });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => api.close(() => r())));

  it('200: PNG with safe headers', async () => {
    const r = await fetch(`${base}/v1/token-logo/4663/${TOK.v3Good}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('x-token-logo')).toBe('creator; verified=no; launchpad=pons-v3');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(r.headers.get('cache-control')).toMatch(/max-age=3600/);
    expect(r.headers.get('access-control-expose-headers')).toContain('x-token-logo');
    const body = Buffer.from(await r.arrayBuffer());
    expect(body.subarray(1, 4).toString()).toBe('PNG');
    const etag = r.headers.get('etag')!;
    const again = await fetch(`${base}/v1/token-logo/4663/${TOK.v3Good}`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
  });

  it('409 lookalike with details; 404 with a reason; 400 for bad input', async () => {
    const l = await fetch(`${base}/v1/token-logo/4663/${TOK.fake}`);
    expect(l.status).toBe(409);
    expect((await l.json()).error).toMatchObject({ code: 'lookalike', details: { resembles: 'USDG', by: 'symbol' } });
    const n = await fetch(`${base}/v1/token-logo/4663/${TOK.notLaunch}`);
    expect(n.status).toBe(404);
    expect((await n.json()).error.details).toEqual({ reason: 'not_a_launch' });
    expect((await fetch(`${base}/v1/token-logo/4663/0x1234`)).status).toBe(400);
    expect((await fetch(`${base}/v1/token-logo/999/${TOK.v3Good}`)).status).toBe(400);
    expect((await fetch(`${base}/v1/token-logo/31337/${TOK.v3Good}`)).status).toBe(404);
  });

  it('answers 404 for every token when creator logos are off', async () => {
    const off = createApiServer(openDb(':memory:'), { log: () => {} });
    await new Promise<void>((r) => off.listen(0, '127.0.0.1', () => r()));
    const r = await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/v1/token-logo/4663/${TOK.v3Good}`);
    expect(r.status).toBe(404);
    await new Promise<void>((r2) => off.close(() => r2()));
  });
});
