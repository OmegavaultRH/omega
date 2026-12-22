/**
 * The Omega x402 facilitator over HTTP (x402 section 7). Sellers' servers call it; browsers do not.
 *
 * Endpoints:
 *   POST /verify     VerifyResponse (read-only)
 *   POST /settle     SettleResponse (eip3009: sends transferWithAuthorization; direct-transfer: consumes the hash)
 *   GET /supported   kinds (x402 versions 1 and 2, exact, Base and Robinhood Chain), signers
 *   GET /health      liveness, any Host (platform health check)
 *   GET /            what this is
 *
 * Bounds as in services/mcp-http: request body size (413), JSON only (415), per-client token bucket (settle costs
 * more), requests and settles in flight (503), a time limit per verify and settle, header and request timeouts, Host
 * allowlist (421), no CORS (a request with an Origin header gets 403). Optional bearer token for /verify and /settle.
 * Privacy: the access log holds the route, status, duration, request id, network, transfer method and the x402
 * result code (and the settlement transaction hash). Never bodies, signatures, addresses, RPC URLs or keys.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Facilitator } from './facilitator.ts';
import { clientKey, RateLimiter } from './ratelimit.ts';

export const FACILITATOR_VERSION = '0.1.0';

export interface FacilitatorServerConfig {
  facilitator: Facilitator;
  /** Largest accepted request body, bytes (default 64 KiB). */
  maxBodyBytes: number;
  rateLimitRps: number;
  rateLimitBurst: number;
  /** Tokens a /settle costs (others cost 1). Default 4. */
  settleCost: number;
  /** Requests being handled at once (default 64) and settles at once (default 16). More get 503. */
  maxInFlight: number;
  maxSettlesInFlight: number;
  /** A verify that takes longer is answered unexpected_verify_error (default 20 s). */
  verifyTimeoutMs: number;
  /** A settle that takes longer is answered settlement_pending or an error (default 60 s; keep above the receipt wait). */
  settleTimeoutMs: number;
  /** Host names served (others 421; /health answers any). Empty: any. */
  allowedHosts: string[];
  /** Bearer token required on /verify and /settle. Unset: open. */
  authToken?: string;
  /** Header the edge OVERWRITES with the client address (x-real-ip on Railway). Unset: the socket peer. */
  clientIpHeader?: string;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  log: (line: Record<string, unknown>) => void;
  now?: () => number;
}

export const DEFAULT_FACILITATOR_SERVER_CONFIG: Omit<FacilitatorServerConfig, 'facilitator'> = {
  maxBodyBytes: 64 * 1024,
  rateLimitRps: 5,
  rateLimitBurst: 100,
  settleCost: 4,
  maxInFlight: 64,
  maxSettlesInFlight: 16,
  verifyTimeoutMs: 20_000,
  settleTimeoutMs: 60_000,
  allowedHosts: [],
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 90_000,
  log: (l) => process.stdout.write(JSON.stringify(l) + '\n'),
};

class HttpFail extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) return reject(new HttpFail(413, `Request body too large (max ${max} bytes).`));
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > max) {
        done = true;
        req.pause();
        return reject(new HttpFail(413, `Request body too large (max ${max} bytes).`));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', () => {
      if (!done) {
        done = true;
        reject(new HttpFail(400, 'Could not read the request body.'));
      }
    });
  });
}

const hostOf = (req: IncomingMessage) => (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
const sha = (s: string) => createHash('sha256').update(s).digest();

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** The network named in a request body, for the access log only (bounded, no addresses). */
function networkOf(body: unknown): string | undefined {
  const n = (body as { paymentRequirements?: { network?: unknown } } | null)?.paymentRequirements?.network;
  return typeof n === 'string' && /^[a-z0-9:-]{1,32}$/i.test(n) ? n : undefined;
}
function methodOf(body: unknown): string {
  const b = body as { paymentRequirements?: { extra?: { assetTransferMethod?: unknown } }; paymentPayload?: { payload?: { assetTransferMethod?: unknown } } } | null;
  const m = b?.paymentRequirements?.extra?.assetTransferMethod ?? b?.paymentPayload?.payload?.assetTransferMethod;
  return m === 'direct-transfer' ? 'direct-transfer' : 'eip3009';
}

export function createFacilitatorServer(partial: Partial<FacilitatorServerConfig> & { facilitator: Facilitator }): Server {
  const cfg: FacilitatorServerConfig = { ...DEFAULT_FACILITATOR_SERVER_CONFIG, ...partial };
  const f = cfg.facilitator;
  const limiter = new RateLimiter(cfg.rateLimitRps, cfg.rateLimitBurst, cfg.now);
  const allowedHosts = new Set(cfg.allowedHosts.map((h) => h.toLowerCase()));
  const token = cfg.authToken ? sha(cfg.authToken) : undefined;
  let inFlight = 0;
  let settlesInFlight = 0;

  const baseHeaders = (requestId: string): Record<string, string> => ({
    'x-request-id': requestId,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string>) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  };

  const server = createServer(
    { headersTimeout: cfg.headersTimeoutMs, requestTimeout: cfg.requestTimeoutMs, keepAliveTimeout: 5_000, connectionsCheckingInterval: Math.min(1_000, Math.max(50, Math.floor(cfg.headersTimeoutMs / 2))) },
    async (req, res) => {
      const started = Date.now();
      const requestId = randomUUID();
      const method = req.method ?? 'GET';
      const headers = baseHeaders(requestId);
      let route = 'unmatched';
      let status = 500;
      const extra: Record<string, unknown> = {};
      let counted = false;
      let countedSettle = false;
      const release = () => {
        if (counted) inFlight--;
        if (countedSettle) settlesInFlight--;
        counted = countedSettle = false;
      };
      try {
        if ((req.url ?? '').length > 2048) throw new HttpFail(414, 'Request URI too long.');
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        const getOnly = () => {
          if (method !== 'GET' && method !== 'HEAD') throw new HttpFail(405, 'Only GET.', { allow: 'GET, HEAD' });
        };

        if (path === '/health') {
          route = '/health';
          getOnly();
          status = 200;
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...headers });
          res.end(method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok', version: FACILITATOR_VERSION, verifyOnly: f.verifyOnly }));
          return;
        }
        if (allowedHosts.size && !allowedHosts.has(hostOf(req))) throw new HttpFail(421, 'Unknown host.');
        // Called by sellers' servers, never by browser pages.
        if (req.headers.origin !== undefined) throw new HttpFail(403, 'Browser requests are not accepted.');

        if (path === '/') {
          route = '/';
          getOnly();
          status = 200;
          sendJson(res, 200, { name: 'omega-x402-facilitator', version: FACILITATOR_VERSION, x402Versions: [1, 2], endpoints: ['POST /verify', 'POST /settle', 'GET /supported'], verifyOnly: f.verifyOnly, auth: token ? 'bearer' : 'none', docs: 'https://docs.omegavault.tech/developers/agents' }, headers);
          return;
        }
        if (path === '/supported') {
          route = '/supported';
          getOnly();
          status = 200;
          sendJson(res, 200, f.supported(), headers);
          return;
        }
        if (path !== '/verify' && path !== '/settle') throw new HttpFail(404, 'Not found. Endpoints: POST /verify, POST /settle, GET /supported.');
        route = path;
        if (method !== 'POST') throw new HttpFail(405, 'Only POST.', { allow: 'POST' });
        if (token) {
          const h = String(req.headers.authorization ?? '');
          const m = /^Bearer (\S{1,512})$/.exec(h);
          if (!m || !timingSafeEqual(sha(m[1]!), token)) throw new HttpFail(401, 'A valid bearer token is required.', { 'www-authenticate': 'Bearer' });
        }
        if (inFlight >= cfg.maxInFlight) throw new HttpFail(503, 'Busy; retry shortly.', { 'retry-after': '2' });
        inFlight++;
        counted = true;
        res.once('close', release);

        const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (ct !== 'application/json') throw new HttpFail(415, 'Content-Type must be application/json.');
        const key = clientKey(req, cfg.clientIpHeader);
        const took = limiter.take(key, path === '/settle' ? cfg.settleCost : 1);
        if (!took.ok) throw new HttpFail(429, 'Too many requests; retry later.', { 'retry-after': String(took.retryAfterSeconds) });
        headers['x-ratelimit-remaining'] = String(took.remaining);
        const raw = await readBody(req, cfg.maxBodyBytes);
        let body: unknown;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new HttpFail(400, 'The body is not JSON.');
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpFail(400, 'Expected a JSON object { x402Version, paymentPayload, paymentRequirements }.');
        const net = networkOf(body);
        if (net) extra.network = net;
        extra.transfer = methodOf(body);

        if (path === '/verify') {
          const r = await withTimeout(f.verify(body), cfg.verifyTimeoutMs, () => ({ isValid: false, invalidReason: 'unexpected_verify_error', invalidMessage: 'Verification took too long; try again.' }));
          extra.result = r.isValid ? 'valid' : r.invalidReason;
          status = r.isValid || !/^invalid_(payload|payment_requirements|x402_version)$/.test(r.invalidReason ?? '') ? 200 : 400;
          sendJson(res, status, r, headers);
          return;
        }
        if (settlesInFlight >= cfg.maxSettlesInFlight) throw new HttpFail(503, 'Busy; retry shortly.', { 'retry-after': '2' });
        settlesInFlight++;
        countedSettle = true;
        const r = await withTimeout(f.settle(body), cfg.settleTimeoutMs, () => ({ success: false, errorReason: 'unexpected_settle_error', errorMessage: 'Settlement took too long; check before retrying.', transaction: '', network: net ?? '' }));
        extra.result = r.success ? 'settled' : r.errorReason;
        if (r.transaction) extra.tx = r.transaction;
        status = r.success || !/^invalid_(payload|payment_requirements|x402_version)$/.test(r.errorReason ?? '') ? 200 : 400;
        sendJson(res, status, r, headers);
      } catch (e) {
        const fl = e instanceof HttpFail ? e : new HttpFail(500, 'Internal error.');
        status = fl.status;
        if (!(e instanceof HttpFail)) cfg.log({ t: new Date().toISOString(), level: 'error', requestId, route, error: e instanceof Error ? e.name : 'unknown' });
        if (fl.status === 413) res.once('finish', () => req.destroy());
        sendJson(res, fl.status, { error: fl.message }, { ...headers, ...fl.headers, ...(fl.status === 413 ? { connection: 'close' } : {}) });
      } finally {
        cfg.log({ t: new Date().toISOString(), requestId, method, route, status, ms: Date.now() - started, ...extra });
      }
    },
  );
  server.maxHeadersCount = 64;
  return server;
}

/** Starts a facilitator server; resolves with its URL and a close function. */
export async function startFacilitatorServer(o: Partial<FacilitatorServerConfig> & { facilitator: Facilitator; port?: number; host?: string }): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const { port = 0, host = '127.0.0.1', ...rest } = o;
  const server = createFacilitatorServer(rest);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const a = server.address() as AddressInfo;
  const h = a.family === 'IPv6' ? `[${a.address}]` : a.address;
  return {
    url: `http://${h}:${a.port}`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
