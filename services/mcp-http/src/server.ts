/**
 * The hosted Omega MCP server: the same tools as `@omega/mcp` over Streamable HTTP (stateless, JSON responses), for
 * MCP clients that connect to remote servers. Public, no accounts, no cookies.
 *
 * What it offers: ONLY the read and unsigned-build tools (UNSIGNED_TOOL_NAMES). The signing tools of the local
 * server (agent key, execute, strategies, paid requests) are never registered here, and the tools object it calls
 * refuses them too, whatever the environment says: agent keys never leave the user's machine.
 *
 * Endpoints:
 *   POST /mcp       MCP JSON-RPC (one message per request; batches are refused)
 *   OPTIONS /mcp    CORS preflight (allowlisted origins only)
 *   GET /health     liveness, no data, any Host (platform health check)
 *   GET /           what this is and where the docs are
 *
 * Bounds: request body size, per-client token bucket (tool calls cost more), requests and tool calls in flight, a
 * timeout per tool call, header and request timeouts. Privacy: the access log holds the method, route, status,
 * duration, request id, the JSON-RPC method and the tool NAME. Never a request body, tool arguments, results, client
 * addresses or user agents.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createOmegaMcpServer, createTools, OMEGA_MCP_VERSION, ToolError, UNSIGNED_TOOL_NAMES, type OmegaTools } from '@omega/mcp';
import { clientKey, RateLimiter } from './ratelimit.ts';

export interface McpHttpConfig {
  /** Robinhood Chain RPC for the tools (default: the public RPC). Ignored when `tools` is given. */
  rpcUrl?: string;
  /** Base RPC for Base agent wallet reads (default: the public Base RPC). Ignored when `tools` is given. */
  baseRpcUrl?: string;
  /** RPCs for Arbitrum One (42161), OP Mainnet (10), Ethereum (1) and Unichain (130), by chain id. Default: their public RPCs. */
  remoteRpcUrls?: Readonly<Record<number, string>>;
  /** Tools to call (tests). They are wrapped by `hostedTools` like the real ones. */
  tools?: OmegaTools;
  /** Largest accepted request body, bytes (default 128 KiB). */
  maxBodyBytes: number;
  /** Token bucket per client: refill per second and burst. */
  rateLimitRps: number;
  rateLimitBurst: number;
  /** Tokens a tools/call costs (other messages cost 1). Default 4. */
  toolCallCost: number;
  /** Requests to /mcp being handled at once, all clients together (default 64). More get 503. */
  maxInFlight: number;
  /** tools/call being handled at once, all clients together (default 16). More get 503. */
  maxToolCallsInFlight: number;
  /** A tool call that takes longer is answered with an error (default 30 s). */
  toolTimeoutMs: number;
  /** Origins allowed to call from a browser. Empty: none (non-browser MCP clients send no Origin). Never "null". */
  corsOrigins: string[];
  /** Host names this server answers for (e.g. mcp.omegavault.tech). Empty: any. /health answers any host. */
  allowedHosts: string[];
  /** Header the edge OVERWRITES with the client address (x-real-ip on Railway). Unset: the socket peer. */
  clientIpHeader?: string;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  log: (line: Record<string, unknown>) => void;
  now?: () => number;
}

export const DEFAULT_MCP_HTTP_CONFIG: McpHttpConfig = {
  maxBodyBytes: 128 * 1024,
  rateLimitRps: 2,
  rateLimitBurst: 60,
  toolCallCost: 4,
  maxInFlight: 64,
  maxToolCallsInFlight: 16,
  toolTimeoutMs: 30_000,
  corsOrigins: [],
  allowedHosts: [],
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  log: (l) => process.stdout.write(JSON.stringify(l) + '\n'),
};

// Signing tools and the local tools that read files on the machine (privacy notes): refused by the hosted server.
const SIGNING = new Set(['agentKeyCreate', 'agentExecute', 'agentPropose', 'agentProposalCancel', 'strategyCreate', 'strategyList', 'strategyStatus', 'strategyCancel', 'strategyScheduler', 'payRequest', 'privacyNotes', 'privacyRagequitBuild', 'privacyWithdrawBuild']);
export const HOSTED_SIGNING_REFUSAL = 'Signing is not available on the hosted Omega server: agent keys stay on the user’s machine. Run the local server (npx -y @omegavaultrh/mcp) with OMEGA_AGENT_SIGNER=1 for that.';

/**
 * The tools as the hosted server calls them: the signing methods always refuse, the signer always reads as off, and
 * every other call is bounded by `timeoutMs`.
 */
export function hostedTools(inner: OmegaTools, timeoutMs: number): OmegaTools {
  return new Proxy(inner, {
    get(target, k, receiver) {
      if (typeof k === 'string' && SIGNING.has(k)) {
        return () => {
          throw new ToolError(HOSTED_SIGNING_REFUSAL);
        };
      }
      if (k === 'agentSignerEnabled') return () => false;
      const v = Reflect.get(target, k, receiver) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ToolError(`This took longer than ${Math.round(timeoutMs / 1000)} s and was stopped. Try again.`)), timeoutMs);
        });
        return Promise.race([Promise.resolve().then(() => (v as (...a: unknown[]) => unknown).apply(target, args)), timeout]).finally(() => clearTimeout(timer));
      };
    },
  });
}

/** JSON-RPC methods named in the access log; anything else is logged as "other". */
const LOGGED_RPC = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call', 'notifications/cancelled', 'resources/list', 'resources/templates/list', 'prompts/list', 'logging/setLevel', 'completion/complete']);
const TOOL_NAMES = new Set(UNSIGNED_TOOL_NAMES);

class HttpFail extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

/** Reads the body up to `max` bytes; past it the request is refused with 413 (and the rest is not read). */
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

export function createMcpHttpServer(partial: Partial<McpHttpConfig> = {}): Server {
  const cfg: McpHttpConfig = { ...DEFAULT_MCP_HTTP_CONFIG, ...partial };
  // The environment handed to the tools is EMPTY of signer settings: OMEGA_AGENT_SIGNER, keystore paths and
  // passphrases are never read by the hosted server, even if the operator sets them by mistake.
  const inner = cfg.tools ?? createTools({ ...(cfg.rpcUrl ? { rpcUrl: cfg.rpcUrl } : {}), ...(cfg.baseRpcUrl ? { baseRpcUrl: cfg.baseRpcUrl } : {}), ...(cfg.remoteRpcUrls ? { remoteRpcUrls: cfg.remoteRpcUrls } : {}), env: {} });
  const tools = hostedTools(inner, cfg.toolTimeoutMs);
  const limiter = new RateLimiter(cfg.rateLimitRps, cfg.rateLimitBurst, cfg.now);
  const allowedHosts = new Set(cfg.allowedHosts.map((h) => h.toLowerCase()));
  const corsOrigins = new Set(cfg.corsOrigins.filter((o) => o !== 'null'));
  let inFlight = 0;
  let toolCallsInFlight = 0;

  const baseHeaders = (requestId: string): Record<string, string> => ({
    'x-request-id': requestId,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    vary: 'Origin',
  });
  const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string>) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  };
  const rpcError = (message: string, code = -32000) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

  const server = createServer(
    { headersTimeout: cfg.headersTimeoutMs, requestTimeout: cfg.requestTimeoutMs, keepAliveTimeout: 5_000, connectionsCheckingInterval: Math.min(1_000, Math.max(50, Math.floor(cfg.headersTimeoutMs / 2))) },
    async (req, res) => {
      const started = Date.now();
      const requestId = randomUUID();
      const method = req.method ?? 'GET';
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const headers = baseHeaders(requestId);
      const corsOk = origin !== undefined && corsOrigins.has(origin);
      if (corsOk) {
        headers['access-control-allow-origin'] = origin;
        headers['access-control-expose-headers'] = 'x-request-id, retry-after, x-ratelimit-remaining, mcp-session-id';
      }
      let route = 'unmatched';
      let status = 500;
      let rpc: string | undefined;
      let tool: string | undefined;
      let counted = false;
      let countedTool = false;
      const release = () => {
        if (counted) inFlight--;
        if (countedTool) toolCallsInFlight--;
        counted = countedTool = false;
      };
      try {
        if ((req.url ?? '').length > 2048) throw new HttpFail(414, 'Request URI too long.');
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;

        if (path === '/health') {
          route = '/health';
          if (method !== 'GET' && method !== 'HEAD') throw new HttpFail(405, 'Only GET.', { allow: 'GET, HEAD' });
          status = 200;
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...headers });
          res.end(method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok', version: OMEGA_MCP_VERSION, tools: UNSIGNED_TOOL_NAMES.length }));
          return;
        }
        // Host allowlist (after /health, which the platform calls with its own host name).
        if (allowedHosts.size && !allowedHosts.has(hostOf(req))) throw new HttpFail(421, 'Unknown host.');

        if (path === '/') {
          route = '/';
          if (method !== 'GET' && method !== 'HEAD') throw new HttpFail(405, 'Only GET.', { allow: 'GET, HEAD' });
          status = 200;
          sendJson(res, 200, { name: 'omega', version: OMEGA_MCP_VERSION, transport: 'streamable-http', endpoint: '/mcp', signing: false, tools: UNSIGNED_TOOL_NAMES, docs: 'https://docs.omegavault.tech/developers/agents' }, headers);
          return;
        }
        if (path !== '/mcp') throw new HttpFail(404, 'Not found. The MCP endpoint is POST /mcp.');
        route = '/mcp';

        if (method === 'OPTIONS') {
          route = 'preflight';
          status = 204;
          res.writeHead(204, {
            ...headers,
            ...(corsOk ? { 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version', 'access-control-max-age': '600' } : {}),
          });
          res.end();
          return;
        }
        // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
        if (method !== 'POST') throw new HttpFail(405, 'Only POST. This server is stateless: no GET stream and no sessions.', { allow: 'POST, OPTIONS' });
        // A browser page from an origin that is not allowlisted is refused outright (MCP: servers must check Origin).
        if (origin !== undefined && !corsOk) throw new HttpFail(403, 'Origin not allowed.');

        if (inFlight >= cfg.maxInFlight) throw new HttpFail(503, 'Busy; retry shortly.', { 'retry-after': '2' });
        inFlight++;
        counted = true;
        res.once('close', release);

        const key = clientKey(req, cfg.clientIpHeader);
        const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (ct !== 'application/json') throw new HttpFail(415, 'Content-Type must be application/json.');
        // Charge one token before reading the body, so a flood of bodies is bounded too.
        const first = limiter.take(key, 1);
        if (!first.ok) throw new HttpFail(429, 'Too many requests; retry later.', { 'retry-after': String(first.retryAfterSeconds) });
        const raw = await readBody(req, cfg.maxBodyBytes);
        let body: unknown;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          throw Object.assign(new HttpFail(400, 'Parse error: the body is not JSON.'), { rpcCode: -32700 });
        }
        if (Array.isArray(body)) throw Object.assign(new HttpFail(400, 'Batches are not supported: send one JSON-RPC message per request.'), { rpcCode: -32600 });
        if (body === null || typeof body !== 'object') throw Object.assign(new HttpFail(400, 'Invalid request: expected a JSON-RPC message.'), { rpcCode: -32600 });
        const m = (body as { method?: unknown }).method;
        if (typeof m === 'string') rpc = LOGGED_RPC.has(m) ? m : 'other';
        let remaining = first.remaining;
        if (m === 'tools/call') {
          const n = (body as { params?: { name?: unknown } }).params?.name;
          tool = typeof n === 'string' && TOOL_NAMES.has(n) ? n : 'unknown';
          const extra = limiter.take(key, Math.max(0, cfg.toolCallCost - 1));
          if (!extra.ok) throw new HttpFail(429, 'Too many tool calls; retry later.', { 'retry-after': String(extra.retryAfterSeconds) });
          remaining = extra.remaining;
          if (toolCallsInFlight >= cfg.maxToolCallsInFlight) throw new HttpFail(503, 'Busy; retry shortly.', { 'retry-after': '2' });
          toolCallsInFlight++;
          countedTool = true;
        }

        for (const [k, v] of Object.entries({ ...headers, 'x-ratelimit-remaining': String(remaining) })) res.setHeader(k, v);
        const mcp = createOmegaMcpServer({ tools, hosted: true, signer: false });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.once('close', () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        status = res.statusCode;
      } catch (e) {
        const f = e instanceof HttpFail ? e : new HttpFail(500, 'Internal error.');
        status = f.status;
        if (!(e instanceof HttpFail)) cfg.log({ t: new Date().toISOString(), level: 'error', requestId, route, error: e instanceof Error ? e.name : 'unknown' });
        // An oversized body is not read further: answer, then close the connection.
        if (f.status === 413) res.once('finish', () => req.destroy());
        sendJson(res, f.status, rpcError(f.message, (e as { rpcCode?: number }).rpcCode ?? -32000), { ...headers, ...f.headers, ...(f.status === 413 ? { connection: 'close' } : {}) });
      } finally {
        cfg.log({ t: new Date().toISOString(), requestId, method, route, status, ms: Date.now() - started, ...(rpc ? { rpc } : {}), ...(tool ? { tool } : {}) });
      }
    },
  );
  server.maxHeadersCount = 64;
  return server;
}
