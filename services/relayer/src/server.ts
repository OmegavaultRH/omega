/**
 * HTTP surface of the Omega privacy relay (node:http, no framework).
 *   GET  /v1/health                               → { status, mode, chainId, publicJobs, balances, asp }
 *   GET  /v1/quote?pool=0x…                       → Quote
 *   POST /v1/jobs   (Authorization: Bearer … — optional in public mode; optional Idempotency-Key) → 202 JobResult
 *   GET  /v1/jobs/{jobId}                         → { jobId, status, txHash }
 *   GET  /v1/asp?pool=0x…                         → { pool, root, labels, policy }   (RELAYER_ASP=true)
 * Every response carries `x-omega-maturity` (local-prototype in anvil mode, live in live mode).
 * Errors: { error: { code, message, requestId } }. Requests are not logged with addresses, bodies, IPs or tokens.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { RelayError, sha256Hex, type Relayer } from './relayer.ts';
import { perMinute, rateKey, type TokenBuckets } from './ratelimit.ts';
import type { Logger } from './log.ts';

export interface ServerOptions {
  maxBodyBytes?: number;
  ipRateLimitPerMin?: number;
  tokenRateLimitPerMin?: number;
  /** Extra, stricter per-token limit for shielded actions (more gas, longer simulation). Default 10/min. */
  actionRateLimitPerMin?: number;
  /**
   * Browser origins allowed to call the relay (CORS). Default none: no Access-Control-* headers, so browsers block
   * cross-origin reads. Only exact `http://127.0.0.1:<port>` / `http://localhost:<port>` origins are accepted here,
   * because this option serves the local anvil relay (the OMEGA web app's devnet build calls it).
   */
  corsOrigins?: readonly string[];
  /**
   * Header a trusted edge OVERWRITES with the client address (e.g. `x-real-ip` on Railway). Without it every client
   * behind the edge shares the edge's socket address, so the per-IP limit becomes one global bucket (red team REL-02).
   */
  clientIpHeader?: string;
  /** Per-IP job limit for tokenless (public) jobs. Default 6/min. Tokens keep their own per-token bucket. */
  publicJobRateLimitPerMin?: number;
  /** Extra fields for /v1/health (balances, ASP). `degraded: true` turns status into "degraded" (HTTP stays 200). */
  health?: () => Record<string, unknown> & { degraded?: boolean };
  /** ASP snapshot for /v1/asp; absent = ASP disabled (404 asp_disabled). */
  asp?: { snapshot(pool: string): { pool: string; root: string; labels: string[]; policy: string } | null };
  /** Slowloris bounds (Node defaults are 60 s / 300 s). */
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
}

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/;
/** Exact https origin: scheme + host (+ optional port), no path, no wildcard. Live mode only. */
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{2,5})?$/;
export const DEFAULT_LIVE_CORS_ORIGINS = ['https://app.omegavault.tech'];

const originOk = (o: string, allowHttps: boolean) => LOCAL_ORIGIN.test(o) || (allowHttps && HTTPS_ORIGIN.test(o));

/**
 * Parse RELAYER_CORS_ORIGINS (comma-separated). Anvil mode: only exact local origins survive. Live mode
 * (`allowHttps`): exact https origins too (e.g. https://app.omegavault.tech). Anything else is dropped.
 */
export function parseCorsOrigins(raw: string | undefined, allowHttps = false): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter((s) => originOk(s, allowHttps));
}

function corsHeaders(req: IncomingMessage, allowed: ReadonlySet<string>): Record<string, string> {
  const o = req.headers.origin;
  if (typeof o !== 'string' || !allowed.has(o)) return {};
  return {
    'access-control-allow-origin': o,
    'access-control-allow-methods': 'GET, POST',
    'access-control-allow-headers': 'authorization, content-type, idempotency-key',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}, maturity = 'local-prototype') {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-omega-maturity': maturity,
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(s);
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] ?? '0');
    if (len > max) return reject(new RelayError(413, 'payload_too_large', `body exceeds ${max} bytes`));
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new RelayError(413, 'payload_too_large', `body exceeds ${max} bytes`));
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer(relayer: Relayer, log: Logger, opts: ServerOptions = {}): Server {
  const max = opts.maxBodyBytes ?? 16 * 1024;
  const ipBuckets: TokenBuckets = perMinute(opts.ipRateLimitPerMin ?? 60, opts.now);
  const tokenBuckets: TokenBuckets = perMinute(opts.tokenRateLimitPerMin ?? 30, opts.now);
  const actionBuckets: TokenBuckets = perMinute(opts.actionRateLimitPerMin ?? 10, opts.now);
  const live = relayer.mode === 'live';
  const cors = new Set((opts.corsOrigins ?? []).filter((o) => originOk(o, live)));
  const publicBuckets: TokenBuckets = perMinute(opts.publicJobRateLimitPerMin ?? 6, opts.now);
  const maturity = relayer.maturity;

  const clientIp = (req: IncomingMessage): string => {
    if (opts.clientIpHeader) {
      const v = req.headers[opts.clientIpHeader.toLowerCase()];
      const last = (Array.isArray(v) ? v.join(',') : v)?.split(',').pop()?.trim();
      if (last && isIP(last)) return last;
    }
    return req.socket.remoteAddress ?? 'unknown';
  };
  const headersTimeout = opts.headersTimeoutMs ?? 10_000;
  const requestTimeout = opts.requestTimeoutMs ?? 30_000;
  const httpOpts = { headersTimeout, requestTimeout, keepAliveTimeout: 5_000, connectionsCheckingInterval: Math.min(1_000, Math.max(50, Math.floor(headersTimeout / 2))) };

  const server = createHttpServer(httpOpts, async (req, res) => {
    const requestId = randomUUID();
    const ch = corsHeaders(req, cors);
    const reply = (status: number, body: unknown, extra: Record<string, string> = {}) => send(res, status, body, { ...ch, ...extra }, maturity);
    if (req.method === 'OPTIONS') {
      res.writeHead(Object.keys(ch).length ? 204 : 403, { ...ch, 'x-omega-maturity': maturity });
      return res.end();
    }
    try {
      const url = new URL(req.url ?? '/', 'http://relay.local');
      const ip = clientIp(req);
      const ipKey = sha256Hex(rateKey(ip));
      const wait = ipBuckets.take(ipKey);
      if (wait) throw new RelayError(429, 'rate_limited', 'too many requests', wait);

      if (req.method === 'GET' && url.pathname === '/v1/health') {
        const extra = opts.health?.() ?? {};
        const { degraded, ...rest } = extra;
        return reply(200, { status: degraded ? 'degraded' : 'ok', maturity, mode: relayer.mode, chainId: relayer.chainId, publicJobs: relayer.publicJobs, ...rest });
      }
      if (req.method === 'GET' && url.pathname === '/v1/quote') {
        return reply(200, await relayer.quote(url.searchParams.get('pool') ?? ''));
      }
      if (req.method === 'GET' && url.pathname === '/v1/asp') {
        if (!opts.asp) throw new RelayError(404, 'asp_disabled', 'this relay does not run the ASP');
        const snap = opts.asp.snapshot(url.searchParams.get('pool') ?? '');
        if (!snap) throw new RelayError(404, 'unknown_pool', 'not an official pool of this ASP');
        return reply(200, snap);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/jobs/')) {
        return reply(200, relayer.getJob(url.pathname.slice('/v1/jobs/'.length)));
      }
      if (url.pathname === '/v1/jobs') {
        if (req.method !== 'POST') throw new RelayError(405, 'method_not_allowed', 'use POST');
        // Public mode: no Authorization header = public job (per-IP bucket). A header that is present must be valid.
        const auth = req.headers.authorization;
        const isPublic = relayer.publicJobs && (auth === undefined || auth.trim() === '' || /^bearer\s*$/i.test(auth.trim()));
        const scope = isPublic ? relayer.publicScope(ipKey) : relayer.authenticate(auth);
        const tw = isPublic ? publicBuckets.take(ipKey) : tokenBuckets.take(scope.hash);
        if (tw) throw new RelayError(429, 'rate_limited', isPublic ? 'too many jobs from this address' : 'too many requests for this token', tw);
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
          throw new RelayError(415, 'unsupported_media_type', 'content-type must be application/json');
        }
        const raw = await readBody(req, max);
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw new RelayError(400, 'invalid_json', 'body is not valid JSON');
        }
        const data = (body as { withdrawal?: { data?: unknown } } | null)?.withdrawal?.data;
        if (typeof data === 'string' && data.length > 2) {
          const aw = actionBuckets.take(scope.hash);
          if (aw) throw new RelayError(429, 'rate_limited', 'too many shielded actions for this token', aw);
        }
        const idem = req.headers['idempotency-key'];
        const result = await relayer.submitJob(body, scope, typeof idem === 'string' ? idem : null, requestId, ipKey);
        return reply(result.replayed ? 200 : 202, { ...result, maturity });
      }
      throw new RelayError(404, 'not_found', 'no such route');
    } catch (e) {
      const err = e instanceof RelayError ? e : new RelayError(500, 'internal', 'internal error');
      log('request_error', { requestId, status: err.status, code: err.code });
      const extra: Record<string, string> = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
      if (err.status === 413) extra.connection = 'close';
      return reply(err.status, { error: { code: err.code, message: err.message, requestId } }, extra);
    }
  });
  server.maxHeadersCount = 64;
  return server;
}
