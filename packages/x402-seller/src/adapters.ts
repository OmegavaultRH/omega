/**
 * Two ways to put the paywall in front of a handler:
 *  - paywallFetch: Fetch API (Request → Response): Hono, Next.js route handlers, Cloudflare Workers, Deno, Bun.
 *  - paywallNode: Node http (req, res), with a handler that returns { status, headers, body }.
 *
 * The paid response is held back until the payment is settled; if settling fails the payer gets a 402 and not the
 * body. Handler responses with status >= 400 are passed through and nothing is settled.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createPaywall, type PaymentInfo, type PaywallConfig, type PaywallRequest, type PlainResponse } from './paywall.ts';

const toResponse = (p: PlainResponse) => new Response(p.body, { status: p.status, headers: p.headers });

export function paywallFetch(cfg: PaywallConfig, handler: (req: Request, payment: PaymentInfo) => Response | Promise<Response>): (req: Request) => Promise<Response> {
  const pw = createPaywall(cfg);
  return async (req) => {
    const pr: PaywallRequest = { method: req.method, url: req.url, header: (n) => req.headers.get(n) ?? undefined };
    const b = await pw.begin(pr);
    if (b.kind === 'respond') return toResponse(b.response);
    let res: Response;
    try {
      res = await handler(req, b.payment);
    } catch {
      b.release();
      return toResponse({ status: 500, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ error: 'The handler failed; nothing was charged.' }) });
    }
    if (res.status >= 400) {
      b.release();
      return res;
    }
    const s = await b.settle();
    if (!s.ok) {
      await res.body?.cancel().catch(() => undefined);
      return toResponse(s.response);
    }
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(s.headers)) headers.set(k, v);
    // X402-S2: a paid answer must not land in a shared cache that would serve it without payment.
    if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-store');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

export interface NodeHandlerResult {
  status?: number;
  headers?: Record<string, string>;
  /** A string or bytes are sent as is; anything else as JSON. */
  body?: unknown;
}

export interface NodePaywallOptions {
  /** Public origin (e.g. https://api.example.com) for the resource URL; default from Host and X-Forwarded-Proto. */
  publicOrigin?: string;
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: unknown) {
  let payload: string | Uint8Array;
  const h = { ...headers };
  if (typeof body === 'string' || body instanceof Uint8Array) payload = body;
  else if (body === undefined) payload = '';
  else {
    payload = JSON.stringify(body);
    if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['content-type'] = 'application/json; charset=utf-8';
  }
  res.writeHead(status, h);
  res.end(payload);
}

export function paywallNode(cfg: PaywallConfig & NodePaywallOptions, handler: (req: IncomingMessage, payment: PaymentInfo) => NodeHandlerResult | Promise<NodeHandlerResult>): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const pw = createPaywall(cfg);
  return async (req, res) => {
    const origin = cfg.publicOrigin?.replace(/\/+$/, '') ?? `${String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() === 'https' || (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
    const pr: PaywallRequest = {
      method: req.method ?? 'GET',
      url: origin + (req.url ?? '/'),
      header: (n) => {
        const v = req.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      },
    };
    const b = await pw.begin(pr);
    if (b.kind === 'respond') return send(res, b.response.status, b.response.headers, b.response.body);
    let r: NodeHandlerResult;
    try {
      r = await handler(req, b.payment);
    } catch {
      b.release();
      return send(res, 500, {}, { error: 'The handler failed; nothing was charged.' });
    }
    const status = r.status ?? 200;
    if (status >= 400) {
      b.release();
      return send(res, status, r.headers ?? {}, r.body);
    }
    const s = await b.settle();
    if (!s.ok) return send(res, s.response.status, s.response.headers, s.response.body);
    const h = r.headers ?? {};
    send(res, status, { ...(Object.keys(h).some((k) => k.toLowerCase() === 'cache-control') ? {} : { 'cache-control': 'private, no-store' }), ...h, ...s.headers }, r.body);
  };
}
