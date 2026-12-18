/**
 * Creator logos for launchpad tokens: `GET /v1/token-logo/:chain/:address`.
 *
 * Why a proxy: a launchpad token's logo is a URL its creator chose (Pons `getTokenInfo().tokenLogo`, observed as
 * arbitrary https:// hosts and ipfs:// CIDs). Loading it in the apps would tell that host who looks at the token, and
 * the creator can swap the picture at any time, including for SVG with script or a copy of a well-known logo.
 * So the apps never load it; they ask this endpoint, which:
 *
 *  1. Refuses verified tokens (the apps ship those logos) and any address that is not a launch of a known launchpad
 *     (Pons v3, v2, older v2 stacks, v1), checked on chain against the launchpad's own factory.
 *  2. Refuses tokens whose name or symbol resembles a verified token, a well-known asset or $OMEGA (409), before any
 *     download (packages/tokens policy: symbolSkeleton + omegaLookalike).
 *  3. Downloads the image with strict limits: https only (ipfs:// through one configured https gateway), port 443,
 *     no credentials in the URL, every DNS answer must be a public address and the connection is pinned to the
 *     checked address (no DNS rebinding), at most 3 redirects and each one is checked again, a total timeout, and a
 *     byte cap enforced while streaming.
 *  4. Decodes only PNG/JPEG/WebP/GIF (magic bytes; SVG and everything else refused), re-encodes to a 128×128 PNG with
 *     no metadata (packages/tokens normalize.ts), and refuses it (409) if it looks like a verified logo (dHash).
 *  5. Caches the answer in memory (bounded by bytes and entries), dedupes concurrent requests and bounds the number
 *     of downloads in flight, globally and per logo host; a host that keeps failing is skipped for a while.
 *  6. Bounds the on-chain metadata reads: a global limit on reads in flight and a global per-minute budget of RPC
 *     calls, charged per call (a request for a random address costs up to ~9 calls), so uncached addresses cannot
 *     turn into unbounded RPC traffic.
 *
 * Privacy: the request carries only the token address; the access log keeps the route template only.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import type { LookupFunction } from 'node:net';
import { parseAbi, type Address, type PublicClient } from 'viem';
import { VERIFIED_TOKENS, verifiedToken } from '@omega/tokens/list';
import { lookalikeOf } from '@omega/tokens/policy';
import { omegaToken } from '@omega/domain';
import { closestLogo, LOOKALIKE_MAX_DISTANCE } from '@omega/tokens/phash';
import { normalizeLogo } from '@omega/tokens/normalize';

// ---------------------------------------------------------------------------------------------------------------
// Address policy (SSRF)
// ---------------------------------------------------------------------------------------------------------------

const v4num = (ip: string) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const inV4 = (ip: string, cidr: string) => {
  const [net, bits] = cidr.split('/') as [string, string];
  const b = Number(bits);
  const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
  return (v4num(ip) & mask) === (v4num(net) & mask);
};
/** IPv4 ranges that are never fetched: private, loopback, link-local, CGNAT, multicast, documentation, benchmark, reserved. */
const V4_BLOCKED = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '255.255.255.255/32'];

function expandV6(ip: string): number[] | null {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  // Embedded dotted IPv4 tail (::ffff:1.2.3.4, 64:ff9b::1.2.3.4).
  const m = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (m) {
    const n = v4num(m[2]!);
    a = `${m[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [h, t] = a.split('::') as [string, string | undefined];
  const head = h ? h.split(':') : [];
  const tail = t !== undefined ? (t ? t.split(':') : []) : [];
  if (t === undefined && head.length !== 8) return null;
  const parts = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (parts.length !== 8) return null;
  const out = parts.map((p) => parseInt(p || '0', 16));
  return out.some((x) => !Number.isFinite(x) || x < 0 || x > 0xffff) ? null : out;
}

/** True only for globally routable unicast addresses. Anything unparsable is refused. */
/** True for the official $OMEGA address on this chain (null until launch). */
export function isOfficialOmega(chainId: number, address: string, official: string | null | undefined = omegaToken(chainId)?.address): boolean {
  return !!official && official.toLowerCase() === address.toLowerCase();
}

export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip.replace(/^\[|\]$/g, ''));
  if (kind === 4) return !V4_BLOCKED.some((c) => inV4(ip, c));
  if (kind !== 6) return false;
  const w = expandV6(ip);
  if (!w) return false;
  const v4From = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  // IPv4-mapped / -compatible, NAT64 (64:ff9b::/96 and 64:ff9b:1::/48), 6to4 (2002::/16): judge the embedded IPv4.
  if (w.slice(0, 5).every((x) => x === 0) && (w[5] === 0xffff || w[5] === 0)) return w[5] === 0xffff ? isPublicAddress(v4From(w[6]!, w[7]!)) : false;
  if (w[0] === 0x64 && w[1] === 0xff9b) return isPublicAddress(v4From(w[6]!, w[7]!));
  if (w[0] === 0x2002) return isPublicAddress(v4From(w[1]!, w[2]!));
  // Global unicast is 2000::/3; within it, refuse Teredo 2001::/32, documentation 2001:db8::/32 and 3fff::/20,
  // ORCHID 2001:10::/28 and 2001:20::/28, benchmarking 2001:2::/48.
  if ((w[0]! & 0xe000) !== 0x2000) return false;
  if (w[0] === 0x2001 && (w[1] === 0 || w[1] === 0xdb8 || w[1] === 2 || (w[1]! & 0xfff0) === 0x10 || (w[1]! & 0xfff0) === 0x20)) return false;
  if ((w[0]! & 0xfff0) === 0x3ff0) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------------------------------------------

export const MAX_LOGO_URL_LENGTH = 512;
const CID = /^[A-Za-z0-9]{20,100}$/;

/**
 * The launchpad's logo string → the one https URL we may fetch, or null. ipfs://CID[/path] and ipfs://ipfs/CID go
 * through the configured gateway; https:// is used as is (default port only, no credentials). Everything else
 * (http, data:, javascript:, ar://, relative, oversized) → null.
 */
export function resolveLogoUrl(raw: string, gateway: string): URL | null {
  const s = raw.trim();
  if (!s || s.length > MAX_LOGO_URL_LENGTH || /[\u0000-\u001f\u007f\s\\]/.test(s)) return null;
  if (/^ipfs:\/\//i.test(s)) {
    const rest = s.slice(7).replace(/^ipfs\//i, '');
    const [cid, ...path] = rest.split('/');
    // Percent-encoded dot segments (%2e%2e) are dot segments to the URL parser: ipfs://CID/%2e%2e/%2e%2e/ipns/x
    // became https://gateway/ipns/x (any path on the gateway, e.g. a mutable IPNS name). Refuse them decoded, and
    // check the result still lies under /ipfs/CID (red team RT6-API-03).
    const dot = (p: string) => /^(\.|%2e){1,2}$/i.test(p);
    if (!cid || !CID.test(cid) || path.some((p) => !/^[A-Za-z0-9._~%-]{1,128}$/.test(p) || dot(p))) return null;
    const g = new URL(gateway);
    const u = new URL(`${g.origin}/ipfs/${cid}${path.length ? `/${path.join('/')}` : ''}`);
    return u.origin === g.origin && (u.pathname === `/ipfs/${cid}` || u.pathname.startsWith(`/ipfs/${cid}/`)) ? u : null;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  if (isIP(u.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(u.hostname)) return null;
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(u.hostname)) return null;
  return u;
}

// ---------------------------------------------------------------------------------------------------------------
// Limited fetch
// ---------------------------------------------------------------------------------------------------------------

export class FetchLimitError extends Error {
  code: 'blocked_address' | 'bad_url' | 'too_many_redirects' | 'http_status' | 'too_large' | 'timeout' | 'network';
  constructor(code: FetchLimitError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export interface LimitedFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  /** DNS resolver (all addresses). Default: node:dns lookup with { all: true }. */
  resolve?: (host: string) => Promise<string[]>;
  /** Address policy. Default: isPublicAddress. Tests may widen it for a local server. */
  allowAddress?: (ip: string) => boolean;
  /** TESTS ONLY: allow http:// and any port (for a local fixture server). Never set in main.ts. */
  insecureHttpForTests?: boolean;
}

const defaultResolve = async (host: string) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * GET a URL with the limits above. Each hop: resolve the host, require EVERY answer to pass `allowAddress` (one
 * private answer fails the request), then connect to the first checked address only (the socket's lookup is pinned,
 * so a second DNS answer cannot redirect the connection). Redirects are followed manually and re-checked.
 */
export async function limitedFetch(url: URL, o: LimitedFetchOptions): Promise<{ body: Buffer; finalUrl: string; contentType: string | null }> {
  const resolve = o.resolve ?? defaultResolve;
  const allow = o.allowAddress ?? isPublicAddress;
  const deadline = Date.now() + o.timeoutMs;
  let current = url;
  for (let hop = 0; hop <= o.maxRedirects; hop++) {
    const isHttps = current.protocol === 'https:';
    if (!isHttps && !(o.insecureHttpForTests && current.protocol === 'http:')) throw new FetchLimitError('bad_url', 'only https is allowed');
    if (!o.insecureHttpForTests && current.port && current.port !== '443') throw new FetchLimitError('bad_url', 'only the default https port is allowed');
    if (current.username || current.password) throw new FetchLimitError('bad_url', 'credentials in URL');
    const host = current.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [host] : await withDeadline(resolve(host), deadline);
    if (!addrs.length || !addrs.every(allow)) throw new FetchLimitError('blocked_address', 'the logo host resolves to a non-public address');
    const pinned = addrs[0]!;
    const res = await withDeadline(
      new Promise<IncomingMessage>((ok, fail) => {
        const lookup: LookupFunction = (_h, opts, cb) => {
          const family = isIP(pinned);
          if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: pinned, family }]);
          else cb(null, pinned, family);
        };
        const req = (isHttps ? httpsRequest : httpRequest)(
          current,
          { method: 'GET', lookup, agent: false, headers: { accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9', 'user-agent': 'OmegaLogoProxy/1 (+https://omegavault.tech)', 'accept-encoding': 'identity' }, timeout: Math.max(1, deadline - Date.now()) },
          ok,
        );
        req.on('timeout', () => req.destroy(new FetchLimitError('timeout', 'logo download timed out')));
        req.on('error', fail);
        req.end();
      }),
      deadline,
    );
    if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
      res.resume();
      const loc = res.headers.location;
      if (!loc || hop === o.maxRedirects) throw new FetchLimitError('too_many_redirects', 'too many redirects');
      let next: URL;
      try {
        next = new URL(loc, current);
      } catch {
        throw new FetchLimitError('bad_url', 'bad redirect');
      }
      current = next;
      continue;
    }
    if (res.statusCode !== 200) {
      res.resume();
      throw new FetchLimitError('http_status', `logo host answered ${res.statusCode}`);
    }
    const len = Number(res.headers['content-length'] ?? NaN);
    if (Number.isFinite(len) && len > o.maxBytes) {
      res.destroy();
      throw new FetchLimitError('too_large', 'logo is too large');
    }
    const body = await withDeadline(
      new Promise<Buffer>((ok, fail) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (c: Buffer) => {
          n += c.length;
          if (n > o.maxBytes) {
            fail(new FetchLimitError('too_large', 'logo is too large'));
            res.destroy();
          } else chunks.push(c);
        });
        res.on('end', () => ok(Buffer.concat(chunks)));
        res.on('error', fail);
        res.on('aborted', () => fail(new FetchLimitError('network', 'aborted')));
      }),
      deadline,
      () => res.destroy(),
    );
    return { body, finalUrl: current.toString(), contentType: (res.headers['content-type'] as string | undefined) ?? null };
  }
  throw new FetchLimitError('too_many_redirects', 'too many redirects');
}

function withDeadline<T>(p: Promise<T>, deadline: number, onTimeout?: () => void): Promise<T> {
  const ms = deadline - Date.now();
  if (ms <= 0) {
    onTimeout?.();
    return Promise.reject(new FetchLimitError('timeout', 'logo download timed out'));
  }
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<never>((_, fail) => {
      t = setTimeout(() => {
        onTimeout?.();
        fail(new FetchLimitError('timeout', 'logo download timed out'));
      }, ms);
    }),
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// Launchpad metadata (on chain)
// ---------------------------------------------------------------------------------------------------------------

/** Pons factories on Robinhood Chain 4663 (docs/research/tokens-and-launchpads-4663.md §1.2, checked 2026-12-15). */
export const PONS_FACTORIES = {
  v2Struct: [
    { id: 'pons-v3', address: '0x134216de473810945cd63d6c874e7a5c42e64ced' },
    { id: 'pons-v2', address: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e' },
    { id: 'pons-v2-archived', address: '0x7e1eabd52ae29598e6483f72dcf1a70b14284db8' },
    { id: 'pons-v2-legacy', address: '0xd3c2280f23d813be8f9a6b5452753efff7799fd7' },
  ],
  v1Struct: [
    { id: 'pons-v1', address: '0xa5aab3f0c6eeadf30ef1d3eb997108e976351feb' },
    { id: 'pons-v1-legacy', address: '0x0c37a24f5d23a486fa692d1500881d698b1f77a4' },
    { id: 'pons-v1-proxy', address: '0xf4fc0cd27fc8ecf17e55ee4c3f7201897df3eb75' },
  ],
} as const;

const FACTORY_V2_ABI = parseAbi([
  'struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }',
  'function getLaunchedToken(address token) view returns (LaunchedToken)',
]);
const FACTORY_V1_ABI = parseAbi(['function getLaunchedToken(address token) view returns ((address token, address deployer, address pairedToken, address positionManager, uint256 positionId, uint256 dexId, uint256 launchConfigId, uint256 restrictionsEndBlock, uint256 supply, bool isToken0, uint24 poolFee, bool exists, uint256 initialBuyAmount))']);
const TOKEN_ABI = parseAbi([
  'struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }',
  'function getTokenInfo() view returns (address tokenDeployer, string tokenLogo, string tokenDescription, Socials tokenSocials)',
  'function logo() view returns (string)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
]);

export interface LaunchpadMetadata {
  launchpad: string;
  logo: string;
  name: string;
  symbol: string;
}

/** Minimal read interface (a viem PublicClient fits; tests pass a fake). */
export type ContractReader = Pick<PublicClient, 'readContract'>;

/** The token's launchpad record and its logo string, or null if no known launchpad launched it. */
export async function readLaunchpadMetadata(rc: ContractReader, token: Address): Promise<LaunchpadMetadata | null> {
  // A revert means "not this launchpad"; a busy refusal from a metered reader must not be mistaken for one.
  const tryRead = async <T>(p: Promise<T>) =>
    p.catch((e: unknown) => {
      if (e instanceof TokenLogoBusyError) throw e;
      return null;
    });
  const v2 = await Promise.all(PONS_FACTORIES.v2Struct.map((f) => tryRead(rc.readContract({ address: f.address, abi: FACTORY_V2_ABI, functionName: 'getLaunchedToken', args: [token] }))));
  let launchpad: string | null = null;
  let logo: string | null = null;
  const i2 = v2.findIndex((r) => r?.exists && r.token.toLowerCase() === token.toLowerCase());
  if (i2 >= 0) {
    launchpad = PONS_FACTORIES.v2Struct[i2]!.id;
    const info = await tryRead(rc.readContract({ address: token, abi: TOKEN_ABI, functionName: 'getTokenInfo' }));
    logo = info ? info[1] : null;
  } else {
    const v1 = await Promise.all(PONS_FACTORIES.v1Struct.map((f) => tryRead(rc.readContract({ address: f.address, abi: FACTORY_V1_ABI, functionName: 'getLaunchedToken', args: [token] }))));
    const i1 = v1.findIndex((r) => r?.exists && r.token.toLowerCase() === token.toLowerCase());
    if (i1 < 0) return null;
    launchpad = PONS_FACTORIES.v1Struct[i1]!.id;
    logo = await tryRead(rc.readContract({ address: token, abi: TOKEN_ABI, functionName: 'logo' }));
  }
  const [name, symbol] = await Promise.all([tryRead(rc.readContract({ address: token, abi: TOKEN_ABI, functionName: 'name' })), tryRead(rc.readContract({ address: token, abi: TOKEN_ABI, functionName: 'symbol' }))]);
  return { launchpad, logo: typeof logo === 'string' ? logo : '', name: typeof name === 'string' ? name : '', symbol: typeof symbol === 'string' ? symbol : '' };
}

// ---------------------------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------------------------

export type TokenLogoResult =
  | { kind: 'image'; png: Buffer; etag: string; launchpad: string }
  | { kind: 'none'; reason: 'verified_in_app' | 'not_a_launch' | 'no_logo' | 'bad_url' | 'fetch_failed' | 'bad_image' | 'unsupported_chain' }
  | { kind: 'lookalike'; resembles: string; by: 'name' | 'symbol' | 'image' };

export interface TokenLogoServiceOptions {
  /** chainId → contract reader. Only chains listed here are served (launchpad metadata exists on 4663). */
  readers: Record<number, ContractReader>;
  /** https gateway for ipfs:// logos (default https://gateway.pinata.cloud; ipfs.io stopped serving third-party sites in Sep 2026). */
  ipfsGateway?: string;
  /** sharp module (injected; the API depends on it, packages/tokens does not). */
  sharp: Parameters<typeof normalizeLogo>[0];
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Downloads in flight at once (default 4); more → busy. */
  maxInFlight?: number;
  /** Downloads in flight per logo host (default 2; the ipfs gateway may use all of `maxInFlight`); more → busy. */
  maxPerHost?: number;
  /** Failed downloads from one host (not the ipfs gateway) before it is skipped for `hostFailureTtlMs` (default 3 / 10 min). */
  hostFailureThreshold?: number;
  hostFailureTtlMs?: number;
  /** Launchpad metadata reads in flight at once (default 4); more → busy. */
  metadataInFlight?: number;
  /** RPC calls per minute for metadata reads, all callers together (default 600); over budget → busy. */
  rpcCallsPerMinute?: number;
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  /** Short TTL for transient failures (network, timeout, 5xx). */
  errorTtlMs?: number;
  now?: () => number;
  fetchOptions?: Partial<LimitedFetchOptions>;
  /** URL policy (default resolveLogoUrl). Tests wrap it to reach a local fixture server. */
  resolveUrl?: (raw: string, gateway: string) => URL | null;
  /** The official $OMEGA per chain (default: OMEGA_TOKEN from @omega/domain). Tests pass their own. */
  officialOmega?: (chainId: number) => string | null | undefined;
}

export const TOKEN_LOGO_DEFAULTS = { maxBytes: 2 * 1024 * 1024, timeoutMs: 8_000, maxRedirects: 3, maxInFlight: 4, maxPerHost: 2, hostFailureThreshold: 3, hostFailureTtlMs: 10 * 60_000, metadataInFlight: 4, rpcCallsPerMinute: 600, cacheMaxEntries: 5_000, cacheMaxBytes: 48 * 1024 * 1024, positiveTtlMs: 6 * 3600_000, negativeTtlMs: 30 * 60_000, errorTtlMs: 5 * 60_000 } as const;

export class TokenLogoBusyError extends Error {}

const UNIQUE_VERIFIED = [...new Map(VERIFIED_TOKENS.map((t) => [t.file, t])).values()];

export class TokenLogoService {
  private readonly o: Required<Omit<TokenLogoServiceOptions, 'fetchOptions' | 'now' | 'resolveUrl' | 'officialOmega'>> & { officialOmega: (chainId: number) => string | null | undefined; fetchOptions: Partial<LimitedFetchOptions>; now: () => number; resolveUrl: (raw: string, gateway: string) => URL | null };
  private readonly cache = new Map<string, { at: number; ttl: number; result: TokenLogoResult; bytes: number }>();
  private cacheBytes = 0;
  private readonly inflight = new Map<string, Promise<TokenLogoResult>>();
  private downloads = 0;
  private readonly hostDownloads = new Map<string, number>();
  private readonly hostFailures = new Map<string, { count: number; until: number }>();
  private metadataReads = 0;
  private rpcBudget: { tokens: number; at: number };
  private readonly metered: Record<number, ContractReader>;
  private readonly gatewayHost: string;

  constructor(o: TokenLogoServiceOptions) {
    this.o = { ...TOKEN_LOGO_DEFAULTS, ipfsGateway: 'https://gateway.pinata.cloud', fetchOptions: {}, now: Date.now, resolveUrl: resolveLogoUrl, officialOmega: (c: number) => omegaToken(c)?.address, ...o } as typeof this.o;
    if (new URL(this.o.ipfsGateway).protocol !== 'https:') throw new Error('ipfs gateway must be https');
    this.gatewayHost = new URL(this.o.ipfsGateway).hostname.toLowerCase();
    this.rpcBudget = { tokens: this.o.rpcCallsPerMinute, at: this.o.now() };
    // Every metadata RPC call takes one unit of the shared per-minute budget.
    this.metered = Object.fromEntries(
      Object.entries(this.o.readers).map(([id, r]) => [
        Number(id),
        { readContract: (async (args: Parameters<ContractReader['readContract']>[0]) => (this.chargeRpc(), r.readContract(args))) as ContractReader['readContract'] },
      ]),
    );
  }

  private chargeRpc() {
    const t = this.o.now();
    const cap = this.o.rpcCallsPerMinute;
    const b = this.rpcBudget;
    b.tokens = Math.min(cap, b.tokens + ((t - b.at) * cap) / 60_000);
    b.at = t;
    if (b.tokens < 1) throw new TokenLogoBusyError('rpc budget');
    b.tokens -= 1;
  }

  /** True while `host` is skipped after repeated failures. */
  private hostBlocked(host: string): boolean {
    const f = this.hostFailures.get(host);
    if (!f) return false;
    if (f.until && f.until <= this.o.now()) {
      this.hostFailures.delete(host);
      return false;
    }
    return f.until > 0;
  }

  private hostFailed(host: string) {
    if (host === this.gatewayHost) return; // our own choice; one bad CID must not block every ipfs logo
    const f = this.hostFailures.get(host) ?? { count: 0, until: 0 };
    this.hostFailures.delete(host);
    f.count++;
    if (f.count >= this.o.hostFailureThreshold) f.until = this.o.now() + this.o.hostFailureTtlMs;
    this.hostFailures.set(host, f);
    while (this.hostFailures.size > 2_000) this.hostFailures.delete(this.hostFailures.keys().next().value!);
  }

  get chains(): number[] {
    return Object.keys(this.o.readers).map(Number);
  }

  async get(chainId: number, address: string): Promise<TokenLogoResult> {
    const addr = address.toLowerCase() as Address;
    const k = `${chainId}:${addr}`;
    const t = this.o.now();
    const hit = this.cache.get(k);
    if (hit && t - hit.at < hit.ttl) {
      this.cache.delete(k);
      this.cache.set(k, hit);
      return hit.result;
    }
    const running = this.inflight.get(k);
    if (running) return running;
    const p = this.compute(chainId, addr).finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    const r = await p.catch((e) => {
      if (e instanceof TokenLogoBusyError) throw e;
      return { kind: 'none', reason: 'fetch_failed' } as TokenLogoResult;
    });
    this.store(k, r);
    return r;
  }

  private store(k: string, r: TokenLogoResult) {
    const bytes = r.kind === 'image' ? r.png.length : 64;
    const ttl = r.kind === 'image' ? this.o.positiveTtlMs : r.kind === 'none' && r.reason === 'fetch_failed' ? this.o.errorTtlMs : this.o.negativeTtlMs;
    const old = this.cache.get(k);
    if (old) {
      this.cacheBytes -= old.bytes;
      this.cache.delete(k);
    }
    while (this.cache.size >= this.o.cacheMaxEntries || this.cacheBytes + bytes > this.o.cacheMaxBytes) {
      const first = this.cache.keys().next();
      if (first.done) break;
      this.cacheBytes -= this.cache.get(first.value)!.bytes;
      this.cache.delete(first.value);
    }
    this.cache.set(k, { at: this.o.now(), ttl, result: r, bytes });
    this.cacheBytes += bytes;
  }

  get cacheStats() {
    return { entries: this.cache.size, bytes: this.cacheBytes, downloadsInFlight: this.downloads, metadataReadsInFlight: this.metadataReads, hostsSkipped: [...this.hostFailures.values()].filter((f) => f.until > this.o.now()).length };
  }

  private async compute(chainId: number, addr: Address): Promise<TokenLogoResult> {
    const reader = this.metered[chainId];
    if (!reader) return { kind: 'none', reason: 'unsupported_chain' };
    if (verifiedToken(chainId, addr)) return { kind: 'none', reason: 'verified_in_app' };
    if (this.metadataReads >= this.o.metadataInFlight) throw new TokenLogoBusyError('busy');
    this.metadataReads++;
    let meta: LaunchpadMetadata | null;
    try {
      meta = await readLaunchpadMetadata(reader, addr);
    } finally {
      this.metadataReads--;
    }
    if (!meta) return { kind: 'none', reason: 'not_a_launch' };
    // The official $OMEGA (OMEGA_TOKEN, set at launch) is named OMEGA by design: never flag it as a look-alike.
    const official = isOfficialOmega(chainId, addr, this.o.officialOmega(chainId));
    const look = official ? null : lookalikeOf(meta.symbol, meta.name);
    if (look) return { kind: 'lookalike', resembles: look.resembles, by: look.reason === 'name_of_verified' ? 'name' : 'symbol' };
    if (!meta.logo.trim()) return { kind: 'none', reason: 'no_logo' };
    const url = this.o.resolveUrl(meta.logo, this.o.ipfsGateway);
    if (!url) return { kind: 'none', reason: 'bad_url' };
    const host = url.hostname.toLowerCase();
    if (this.hostBlocked(host)) return { kind: 'none', reason: 'fetch_failed' };
    const perHost = host === this.gatewayHost ? this.o.maxInFlight : this.o.maxPerHost;
    if (this.downloads >= this.o.maxInFlight || (this.hostDownloads.get(host) ?? 0) >= perHost) throw new TokenLogoBusyError('busy');
    this.downloads++;
    this.hostDownloads.set(host, (this.hostDownloads.get(host) ?? 0) + 1);
    // The slot is held through decoding too (red team RT6-API-04): a 50 KB PNG can decode to 4096×4096 RGBA (64 MB)
    // and downloads finish fast, so releasing the slot before sharp ran left decodes in parallel unbounded.
    let n: Awaited<ReturnType<typeof normalizeLogo>>;
    try {
      let body: Buffer;
      try {
        ({ body } = await limitedFetch(url, { maxBytes: this.o.maxBytes, timeoutMs: this.o.timeoutMs, maxRedirects: this.o.maxRedirects, ...this.o.fetchOptions }));
        this.hostFailures.delete(host);
      } catch {
        this.hostFailed(host);
        return { kind: 'none', reason: 'fetch_failed' };
      }
      try {
        n = await normalizeLogo(this.o.sharp, body);
      } catch {
        return { kind: 'none', reason: 'bad_image' };
      }
    } finally {
      this.downloads--;
      const left = (this.hostDownloads.get(host) ?? 1) - 1;
      if (left > 0) this.hostDownloads.set(host, left);
      else this.hostDownloads.delete(host);
    }
    const near = closestLogo([n.dhash, n.dhashDark], UNIQUE_VERIFIED);
    if (!official && near && near.distance <= LOOKALIKE_MAX_DISTANCE) return { kind: 'lookalike', resembles: UNIQUE_VERIFIED[near.index]!.symbol, by: 'image' };
    return { kind: 'image', png: n.png, etag: `"${createHash('sha256').update(n.png).digest('hex').slice(0, 32)}"`, launchpad: meta.launchpad };
  }
}
