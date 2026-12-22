/**
 * The server side of x402 (HTTP transport, versions 1 and 2), framework-neutral:
 *
 *   no payment header       → 402, PAYMENT-REQUIRED header (base64 JSON, version 2) + a version 1 JSON body
 *   PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1)
 *     → match it to one of the offered requirements → POST {facilitator}/verify
 *     → run the handler → POST {facilitator}/settle
 *     → the handler's response + PAYMENT-RESPONSE (v2) / X-PAYMENT-RESPONSE (v1)
 *   settle fails            → 402 with the failure in PAYMENT-RESPONSE: the paid body is NOT delivered
 *   handler answers >= 400  → passed through, nothing settled (the payer is not charged for errors)
 *
 * No dependencies; runs on Node 20+, Workers, Deno, Bun (fetch, TextEncoder, atob/btoa). Facilitator calls are
 * bounded in time and response size.
 */
import { methodOf, OMEGA_FACILITATOR_URL, PaywallConfigError, toV1, chainOfNetwork, type PaymentRequirements } from './requirements.ts';

export interface PaywallRequest {
  method: string;
  /** Absolute URL of the request (the resource URL shown to payers). */
  url: string;
  header(name: string): string | undefined;
}

export interface PlainResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface VerifyResult {
  isValid: boolean;
  invalidReason?: string;
  invalidMessage?: string;
  payer?: string;
}
export interface SettleResult {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
}

export interface PaywallConfig {
  /** What you accept (see usdcOnBase, usdgOnRobinhood, withDirectTransfer, acceptOmegaStablecoins), or a function of the request. */
  accepts: readonly PaymentRequirements[] | ((req: PaywallRequest) => readonly PaymentRequirements[] | Promise<readonly PaymentRequirements[]>);
  /** Facilitator base URL (default: the Omega facilitator). */
  facilitatorUrl?: string;
  /** Bearer token for the facilitator, if it requires one. */
  facilitatorToken?: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  /** Resource URL to advertise (default: the request URL). Set it behind proxies so payers see the public URL. */
  resourceUrl?: string | ((req: PaywallRequest) => string);
  verifyTimeoutMs?: number;
  /** Settles wait for a receipt: keep this above the facilitator's receipt wait (default 70 s). */
  settleTimeoutMs?: number;
  maxFacilitatorResponseBytes?: number;
  fetch?: typeof fetch;
}

export interface PaymentInfo {
  version: 1 | 2;
  payer: string | undefined;
  requirement: PaymentRequirements;
}

export type Begin =
  | { kind: 'respond'; response: PlainResponse }
  | {
      kind: 'paid';
      payment: PaymentInfo;
      /** Settles and releases the payment. */
      settle: () => Promise<{ ok: true; headers: Record<string, string>; result: SettleResult } | { ok: false; response: PlainResponse; result?: SettleResult }>;
      /** Releases the payment without settling (the handler failed or answered >= 400). Idempotent. */
      release: () => void;
    };

/**
 * What makes a payment single-use: the EIP-3009 (from, nonce) or the direct transfer's transaction hash. Null when
 * neither is present (the facilitator refuses it anyway).
 */
export function paymentKey(payment: unknown): string | null {
  const p = isObj(payment) && isObj(payment.payload) ? payment.payload : null;
  if (!p) return null;
  const a = isObj(p.authorization) ? p.authorization : null;
  if (a && typeof a.from === 'string' && typeof a.nonce === 'string') return `auth:${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`;
  if (typeof p.transaction === 'string') return `tx:${p.transaction.toLowerCase()}`;
  return null;
}

// ------------------------------------------------------------------------------------------------ base64 JSON
const enc = new TextEncoder();
const dec = new TextDecoder();
export function b64encodeJson(v: unknown): string {
  const bytes = enc.encode(JSON.stringify(v));
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64decodeJson(v: string, maxChars = 32 * 1024): unknown {
  const t = v.trim();
  if (!t || t.length > maxChars || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) throw new Error('not base64');
  const std = t.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std); // forgiving base64: padding optional
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(dec.decode(bytes));
}

// ------------------------------------------------------------------------------------------------ facilitator calls
class FacilitatorUnavailable extends Error {}

async function readBounded(r: Response, max: number): Promise<string> {
  if (!r.body) return '';
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new FacilitatorUnavailable('facilitator response too large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return dec.decode(all);
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const lower = (s: unknown) => (typeof s === 'string' ? s.toLowerCase() : '');

export function createPaywall(cfg: PaywallConfig) {
  // Red team X402-S1: the handler runs between verify and settle. Without this, one payment header sent N times at once
  // verified N times (nothing settled yet) and ran the handler N times; only the settle was single-use.
  const inFlight = new Set<string>();
  const base = (cfg.facilitatorUrl ?? OMEGA_FACILITATOR_URL).replace(/\/+$/, '');
  let fu: URL;
  try {
    fu = new URL(base);
  } catch {
    throw new PaywallConfigError('facilitatorUrl is not a URL.');
  }
  if (fu.protocol !== 'https:' && !(fu.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(fu.hostname))) throw new PaywallConfigError('facilitatorUrl must be https (http only for localhost).');
  const doFetch = cfg.fetch ?? fetch;
  const maxBytes = cfg.maxFacilitatorResponseBytes ?? 64 * 1024;
  if (Array.isArray(cfg.accepts) && cfg.accepts.length === 0) throw new PaywallConfigError('accepts is empty.');

  async function call(path: '/verify' | '/settle', body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await doFetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(cfg.facilitatorToken ? { authorization: `Bearer ${cfg.facilitatorToken}` } : {}) },
        body: JSON.stringify(body),
        signal: ac.signal,
        redirect: 'error',
      });
      const text = await readBounded(r, maxBytes);
      if (r.status !== 200 && r.status !== 400) throw new FacilitatorUnavailable(`facilitator status ${r.status}`);
      const j = JSON.parse(text) as unknown;
      if (!isObj(j)) throw new FacilitatorUnavailable('facilitator answer is not an object');
      return j;
    } catch (e) {
      throw e instanceof FacilitatorUnavailable ? e : new FacilitatorUnavailable(ac.signal.aborted ? 'facilitator timeout' : 'facilitator unreachable');
    } finally {
      clearTimeout(t);
    }
  }

  const resourceOf = (req: PaywallRequest) => ({
    url: typeof cfg.resourceUrl === 'function' ? cfg.resourceUrl(req) : (cfg.resourceUrl ?? req.url),
    description: cfg.description ?? '',
    mimeType: cfg.mimeType ?? 'application/json',
  });

  function paymentRequired(accepts: readonly PaymentRequirements[], req: PaywallRequest, error: string, extraHeaders: Record<string, string> = {}): PlainResponse {
    const resource = resourceOf(req);
    const v2 = { x402Version: 2, error, resource: { ...resource, ...(cfg.serviceName ? { serviceName: cfg.serviceName.slice(0, 32) } : {}) }, accepts };
    const v1 = { x402Version: 1, error, accepts: accepts.map((r) => toV1(r, resource)) };
    return {
      status: 402,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'payment-required': b64encodeJson(v2), 'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE', ...extraHeaders },
      body: JSON.stringify(v1),
    };
  }
  const plain = (status: number, error: string): PlainResponse => ({ status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: JSON.stringify({ error }) });

  /** The offered requirement a payment is for, and what to send the facilitator as paymentRequirements. */
  function match(version: 1 | 2, p: Record<string, unknown>, accepts: readonly PaymentRequirements[], resource: { url: string; description: string; mimeType: string }): { req: PaymentRequirements; sent: unknown } | null {
    if (version === 2) {
      const a = p.accepted;
      if (!isObj(a)) return null;
      const r = accepts.find((x) => x.scheme === a.scheme && a.network === x.network && lower(x.asset) === lower(a.asset) && lower(x.payTo) === lower(a.payTo) && x.amount === String(a.amount) && methodOf(x) === methodOf(a));
      return r ? { req: r, sent: r } : null;
    }
    const inner = isObj(p.payload) ? p.payload : {};
    const method = inner.assetTransferMethod === 'direct-transfer' ? 'direct-transfer' : 'eip3009';
    const to = isObj(inner.authorization) ? inner.authorization.to : inner.to;
    const chain = chainOfNetwork(p.network);
    const r = accepts.find((x) => x.scheme === p.scheme && chain !== null && chainOfNetwork(x.network) === chain && methodOf(x) === method && (to === undefined || lower(to) === lower(x.payTo)));
    return r ? { req: r, sent: toV1(r, resource) } : null;
  }

  async function begin(req: PaywallRequest): Promise<Begin> {
    const accepts = typeof cfg.accepts === 'function' ? await cfg.accepts(req) : cfg.accepts;
    if (!accepts.length) throw new PaywallConfigError('accepts is empty.');
    const v2h = req.header('payment-signature');
    const v1h = req.header('x-payment');
    if (!v2h && !v1h) return { kind: 'respond', response: paymentRequired(accepts, req, 'PAYMENT-SIGNATURE header is required') };
    let payment: unknown;
    try {
      payment = b64decodeJson((v2h ?? v1h)!);
    } catch {
      return { kind: 'respond', response: paymentRequired(accepts, req, 'The payment header is not base64 JSON.') };
    }
    if (!isObj(payment) || (payment.x402Version !== 1 && payment.x402Version !== 2)) return { kind: 'respond', response: paymentRequired(accepts, req, 'Unsupported x402Version in the payment.') };
    const version = payment.x402Version as 1 | 2;
    const resource = resourceOf(req);
    const m = match(version, payment, accepts, resource);
    if (!m) return { kind: 'respond', response: paymentRequired(accepts, req, 'The payment does not match any accepted payment option.') };
    const body = { x402Version: version, paymentPayload: payment, paymentRequirements: m.sent };

    let v: Record<string, unknown>;
    try {
      v = await call('/verify', body, cfg.verifyTimeoutMs ?? 15_000);
    } catch {
      return { kind: 'respond', response: plain(503, 'The payment facilitator is unavailable; try again shortly.') };
    }
    if (v.isValid !== true) {
      const reason = typeof v.invalidReason === 'string' ? v.invalidReason.slice(0, 100) : 'invalid_payment';
      return { kind: 'respond', response: paymentRequired(accepts, req, `Payment refused: ${reason}`) };
    }
    const responseHeader = version === 2 ? 'payment-response' : 'x-payment-response';
    const payer = typeof v.payer === 'string' ? v.payer : undefined;
    const pk = paymentKey(payment);
    if (pk !== null) {
      if (inFlight.has(pk)) return { kind: 'respond', response: paymentRequired(accepts, req, 'This payment is already being used by another request.') };
      inFlight.add(pk);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (pk !== null) inFlight.delete(pk);
    };
    return {
      kind: 'paid',
      payment: { version, payer, requirement: m.req },
      release,
      async settle() {
        try {
          return await settleOnce();
        } finally {
          release();
        }
      },
    };

    async function settleOnce(): Promise<{ ok: true; headers: Record<string, string>; result: SettleResult } | { ok: false; response: PlainResponse; result?: SettleResult }> {
      let s: Record<string, unknown>;
      try {
        s = await call('/settle', body, cfg.settleTimeoutMs ?? 70_000);
      } catch {
        return { ok: false, response: plain(502, 'The payment could not be settled (facilitator unavailable); its state is unknown. Nothing was delivered.') };
      }
      const result: SettleResult = {
        success: s.success === true,
        transaction: typeof s.transaction === 'string' ? s.transaction : '',
        network: typeof s.network === 'string' ? s.network : '',
        ...(typeof s.payer === 'string' ? { payer: s.payer } : {}),
        ...(typeof s.amount === 'string' ? { amount: s.amount } : {}),
        ...(typeof s.errorReason === 'string' ? { errorReason: s.errorReason.slice(0, 100) } : {}),
      };
      if (!result.success) return { ok: false, result, response: paymentRequired(accepts, req, `Settlement failed: ${result.errorReason ?? 'unknown'}`, { [responseHeader]: b64encodeJson(result) }) };
      return { ok: true, result, headers: { [responseHeader]: b64encodeJson(result), 'access-control-expose-headers': 'PAYMENT-RESPONSE, X-PAYMENT-RESPONSE' } };
    }
  }

  return { begin, paymentRequired };
}

export type Paywall = ReturnType<typeof createPaywall>;
