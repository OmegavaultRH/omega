/**
 * Paying for an API per call (HTTP 402 "Payment Required", the open x402 format, versions 1 and 2) from an Omega agent
 * wallet, in USDC on Base (8453).
 *
 * x402's `exact` EVM scheme is a signature the payer signs (EIP-3009 transferWithAuthorization, or Permit2). An Omega
 * agent wallet is a contract without ERC-1271 and cannot sign those, and its agent key holds no funds. So the payment
 * here is a DIRECT on-chain USDC transfer from the agent wallet (one `execute`, checked like every agent batch), and the
 * retry carries a proof with the transaction hash. Servers (or facilitators) that only verify a signed authorization
 * will not accept it; this only works with providers that verify an on-chain transfer by its hash. The owner decides
 * who may be paid: the payee must be on the wallet's recipient allowlist (and the contract enforces it again).
 *
 * Limits: never more than the agent's per-call `maxAmount` AND the wallet's remaining USDC caps; https only, no
 * private, loopback, link-local or other special addresses (checked on the address the connection really uses, so DNS
 * rebinding cannot slip past), redirects only within the same origin, response size and time limits.
 */
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { encodeFunctionData, erc20Abi, getAddress, isAddress, type Address, type Hex, type PublicClient } from 'viem';
import { formatUnits, parseUnits } from '@omega/domain';
import { AgentWalletError, readAgentWallet } from './agentWallet.ts';
import { AgentSignerError, listAgentKeys, signerEnabled } from './agentSigner.ts';
import { broadcastSigned, resolveSigned, sanitizeError, signAgentBatch, waitMined } from './agentSend.ts';
import type { StrategyStore } from './strategyStore.ts';

type Env = Record<string, string | undefined>;

export const PAY_CHAIN_ID = 8453;
export const USDC_BASE = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
export const TRANSFER_METHOD = 'direct-transfer';

// ------------------------------------------------------------------------------------------------ parsing a 402
export interface PaymentOption {
  version: 1 | 2;
  scheme: string;
  network: string;
  chainId: number | null;
  amount: bigint;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  resource: string | null;
  description: string | null;
  extra: Record<string, unknown>;
  /** The option exactly as the server sent it (echoed back in a version 2 proof). */
  raw: Record<string, unknown>;
}

export interface PaymentRequired {
  version: 1 | 2;
  error: string | null;
  resource: Record<string, unknown> | null;
  options: PaymentOption[];
  /** Options that could not be read, with why. */
  ignored: string[];
}

export function networkChainId(n: string): number | null {
  const s = String(n ?? '').trim().toLowerCase();
  if (s === 'base' || s === 'base-mainnet') return 8453;
  const m = /^eip155:(\d{1,12})$/.exec(s);
  return m ? Number(m[1]) : null;
}

function b64json(v: string): unknown {
  const t = v.trim();
  if (t.length > 64 * 1024 || !/^[A-Za-z0-9+/=_-]+$/.test(t)) throw new Error('not base64');
  return JSON.parse(Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

/** Reads the payment requirements of a 402: the PAYMENT-REQUIRED header (version 2) or the JSON body (version 1 or 2). */
export function parsePaymentRequired(headers: Record<string, string>, body: string): PaymentRequired | null {
  let doc: unknown = null;
  const h = headers['payment-required'];
  if (h) {
    try {
      doc = b64json(h);
    } catch {
      doc = null;
    }
  }
  if (!doc) {
    try {
      doc = JSON.parse(body);
    } catch {
      return null;
    }
  }
  const d = doc as { x402Version?: unknown; accepts?: unknown; error?: unknown; resource?: unknown };
  if (!d || typeof d !== 'object' || !Array.isArray(d.accepts)) return null;
  const version = d.x402Version === 2 ? 2 : d.x402Version === 1 ? 1 : null;
  if (!version) return null;
  const options: PaymentOption[] = [];
  const ignored: string[] = [];
  d.accepts.slice(0, 16).forEach((a: unknown, k: number) => {
    const o = a as Record<string, unknown>;
    const amt = version === 2 ? o?.amount : (o?.maxAmountRequired ?? o?.amount);
    if (!o || typeof o !== 'object') return void ignored.push(`option ${k + 1}: not an object`);
    if (typeof amt !== 'string' || !/^\d{1,30}$/.test(amt)) return void ignored.push(`option ${k + 1}: no whole-number amount`);
    if (typeof o.payTo !== 'string' || !isAddress(o.payTo, { strict: false })) return void ignored.push(`option ${k + 1}: payTo is not an EVM address`);
    if (typeof o.asset !== 'string' || !isAddress(o.asset, { strict: false })) return void ignored.push(`option ${k + 1}: asset is not an EVM address`);
    const res = version === 1 ? o.resource : (d.resource as { url?: unknown } | undefined)?.url;
    options.push({
      version,
      scheme: String(o.scheme ?? ''),
      network: String(o.network ?? ''),
      chainId: networkChainId(String(o.network ?? '')),
      amount: BigInt(amt),
      asset: getAddress(o.asset.toLowerCase()),
      payTo: getAddress(o.payTo.toLowerCase()),
      maxTimeoutSeconds: Number.isFinite(Number(o.maxTimeoutSeconds)) ? Number(o.maxTimeoutSeconds) : 60,
      resource: typeof res === 'string' ? res : null,
      description: typeof o.description === 'string' ? o.description.slice(0, 300) : null,
      extra: o.extra && typeof o.extra === 'object' ? (o.extra as Record<string, unknown>) : {},
      raw: o,
    });
  });
  return { version, error: typeof d.error === 'string' ? d.error.slice(0, 300) : null, resource: version === 2 && d.resource && typeof d.resource === 'object' ? (d.resource as Record<string, unknown>) : null, options, ignored };
}

/** The option this wallet can pay: scheme exact, Base, USDC, amount > 0; the cheapest first. */
export function choosePaymentOption(p: PaymentRequired): { option?: PaymentOption; why: string[] } {
  const why: string[] = [...p.ignored];
  const ok = p.options.filter((o) => {
    if (o.scheme !== 'exact') return void why.push(`${o.scheme || '(no scheme)'} on ${o.network}: only the "exact" scheme is supported`);
    if (o.chainId !== PAY_CHAIN_ID) return void why.push(`${o.network}: only Base (8453) is supported`);
    if (o.asset !== USDC_BASE) return void why.push(`${o.asset}: only USDC on Base (${USDC_BASE}) is supported`);
    const tm = o.extra.assetTransferMethod;
    if (tm !== undefined && tm !== 'eip3009' && tm !== TRANSFER_METHOD) return void why.push(`${String(tm)}: not a transfer method this wallet can use`);
    if (o.amount === 0n) return void why.push('amount 0');
    return true;
  });
  ok.sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
  return ok[0] ? { option: ok[0], why } : { why };
}

/** The retry header carrying the proof: name and base64 JSON value. */
export function paymentProofHeader(p: PaymentRequired, o: PaymentOption, proof: { hash: Hex; from: Address }): { name: string; value: string } {
  const payload = { transaction: proof.hash, from: proof.from, to: o.payTo, value: o.amount.toString(), asset: o.asset };
  const body =
    o.version === 2
      ? { x402Version: 2, ...(p.resource ? { resource: p.resource } : {}), accepted: { ...o.raw, extra: { ...o.extra, assetTransferMethod: TRANSFER_METHOD } }, payload }
      : { x402Version: 1, scheme: o.scheme, network: o.network, payload: { ...payload, assetTransferMethod: TRANSFER_METHOD } };
  return { name: o.version === 2 ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT', value: Buffer.from(JSON.stringify(body)).toString('base64') };
}

export function decodeSettlement(headers: Record<string, string>): unknown {
  const h = headers['payment-response'] ?? headers['x-payment-response'];
  if (!h) return null;
  try {
    return b64json(h);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ guarded HTTP
export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  truncated: boolean;
}
export type HttpFetch = (r: HttpRequest, limits: { maxBytes: number; timeoutMs: number }) => Promise<HttpResponse>;

export class FetchRefused extends Error {}

const blocked = (() => {
  const b = new net.BlockList();
  for (const [a, p] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) b.addSubnet(a, p, 'ipv4');
  for (const [a, p] of [
    ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ] as const) b.addSubnet(a, p, 'ipv6');
  return b;
})();

/** True for any address an outside API must never resolve to (private, loopback, link-local, special, multicast). */
export function isBlockedIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return blocked.check(ip, 'ipv4');
  if (v === 6) {
    const low = ip.toLowerCase();
    const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return true; // IPv4-mapped / compatible: refused outright
    return blocked.check(ip, 'ipv6');
  }
  return true;
}

/** https, a public host name or address, no credentials, default or explicit port. */
export function checkUrl(u: string): URL {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new FetchRefused(`"${String(u).slice(0, 100)}" is not a URL.`);
  }
  if (url.protocol !== 'https:') throw new FetchRefused('Only https URLs can be requested.');
  if (url.username || url.password) throw new FetchRefused('URLs with credentials are refused.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new FetchRefused(`${host} is a local name.`);
  if (net.isIP(host) && isBlockedIp(host)) throw new FetchRefused(`${host} is a private or special address.`);
  if (!net.isIP(host) && !host.includes('.')) throw new FetchRefused(`${host} is not a public host name.`);
  return url;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;
/** dns.lookup that refuses blocked addresses: used for the socket itself, so the checked address is the one connected to. */
export function guardedLookup(hostname: string, opts: dns.LookupOptions | number | undefined, cb: LookupCb): void {
  const o = typeof opts === 'object' && opts ? opts : {};
  dns.lookup(hostname, { all: true, ...(o.family ? { family: o.family } : {}) }, (err, addrs) => {
    if (err) return cb(err, '');
    const list = (addrs as dns.LookupAddress[]) ?? [];
    const bad = list.find((a) => isBlockedIp(a.address));
    if (!list.length || bad) return cb(Object.assign(new Error(`${hostname} resolves to a private or special address`), { code: 'EBLOCKED' }), '');
    if (o.all) return cb(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
}

/** The real fetch: node https with the guarded lookup, size and time limits, no automatic redirects. */
export const guardedFetch: HttpFetch = (r, limits) =>
  new Promise((resolve, reject) => {
    const url = checkUrl(r.url);
    const req = https.request(
      url,
      { method: r.method, headers: { ...r.headers, ...(r.body !== undefined ? { 'content-length': String(Buffer.byteLength(r.body)) } : {}) }, lookup: guardedLookup as never, timeout: limits.timeoutMs, maxHeaderSize: 32 * 1024 },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (truncated) return;
          if (n + c.length > limits.maxBytes) {
            chunks.push(c.subarray(0, limits.maxBytes - n));
            n = limits.maxBytes;
            truncated = true;
            res.destroy();
            done();
            return;
          }
          chunks.push(c);
          n += c.length;
        });
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(t);
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks), truncated });
        };
        res.on('end', done);
        res.on('error', (e) => (truncated ? done() : reject(e)));
      },
    );
    const t = setTimeout(() => req.destroy(new FetchRefused(`No complete answer within ${limits.timeoutMs} ms.`)), limits.timeoutMs);
    req.on('timeout', () => req.destroy(new FetchRefused(`No answer within ${limits.timeoutMs} ms.`)));
    req.on('error', (e) => {
      clearTimeout(t);
      reject((e as NodeJS.ErrnoException).code === 'EBLOCKED' ? new FetchRefused(e.message) : e);
    });
    if (r.body !== undefined) req.write(r.body);
    req.end();
  });

// ------------------------------------------------------------------------------------------------ the tool
export interface PayRequestInput {
  url: string;
  agentWallet: string;
  /** Most the agent will pay for this call, USDC decimal. */
  maxAmount: string;
  method?: 'GET' | 'POST';
  body?: string;
  headers?: Record<string, string>;
  agent?: string;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

const FORBIDDEN_HEADERS = /^(host|content-length|transfer-encoding|connection|upgrade|proxy-.*|te|trailer|keep-alive|cookie|authorization|x-payment.*|payment-.*)$/i;
const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

export function createPayTool(o: { env: Env; clientFor: (chainId: number) => PublicClient; factoryFor: (chainId: number) => Address | undefined; store: StrategyStore; exclusive: <T>(fn: () => Promise<T>) => Promise<T>; fetch?: HttpFetch; now?: () => number; receiptTimeoutMs?: number }) {
  const fetcher = o.fetch ?? guardedFetch;
  const now = o.now ?? Date.now;

  async function send(url: URL, i: PayRequestInput, extra: Record<string, string>, limits: { maxBytes: number; timeoutMs: number }): Promise<HttpResponse & { finalUrl: string }> {
    let cur = url;
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetcher({ url: cur.toString(), method: i.method ?? 'GET', headers: { 'user-agent': 'omega-mcp', accept: 'application/json, text/plain, */*', ...(i.headers ?? {}), ...extra, ...(i.body !== undefined && !Object.keys(i.headers ?? {}).some((k) => k.toLowerCase() === 'content-type') ? { 'content-type': 'application/json' } : {}) }, ...(i.body !== undefined ? { body: i.body } : {}) }, limits);
      if (res.status < 300 || res.status > 399 || !res.headers.location) return { ...res, finalUrl: cur.toString() };
      const next = new URL(res.headers.location, cur);
      if (next.origin !== url.origin) return { ...res, finalUrl: cur.toString() }; // never follow (or send a proof) to another origin
      cur = next;
    }
    throw new FetchRefused('Too many redirects.');
  }

  function respond(res: HttpResponse & { finalUrl: string }, extra: Record<string, unknown>) {
    const ct = res.headers['content-type'] ?? '';
    const text = /json|text|xml|csv|yaml|javascript/i.test(ct) || !ct ? res.body.toString('utf8') : null;
    return j({ status: res.status, url: res.finalUrl, contentType: ct || null, bytes: res.body.length, truncated: res.truncated, body: text ?? `(binary ${ct}, ${res.body.length} bytes, not shown)`, ...extra });
  }

  async function payRequest(i: PayRequestInput) {
    if (!signerEnabled(o.env)) throw new AgentSignerError('Paid requests need the agent signer. The operator enables it with OMEGA_AGENT_SIGNER=1.');
    const url = checkUrl(i.url);
    const wallet = (() => {
      const t = String(i.agentWallet ?? '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new AgentWalletError('agentWallet is not an address.');
      return getAddress(t.toLowerCase());
    })();
    if (!/^\d+(\.\d{1,6})?$/.test(String(i.maxAmount ?? '').trim())) throw new AgentWalletError('maxAmount: the most to pay for this call, in USDC, e.g. "0.05".');
    const maxAmount = parseUnits(String(i.maxAmount).trim(), 6);
    for (const k of Object.keys(i.headers ?? {})) if (FORBIDDEN_HEADERS.test(k) || !/^[A-Za-z0-9-]{1,64}$/.test(k)) throw new AgentWalletError(`Header ${k} cannot be set.`);
    if (Object.keys(i.headers ?? {}).length > 12) throw new AgentWalletError('At most 12 headers.');
    if (i.body !== undefined && (i.method ?? 'GET') !== 'POST') throw new AgentWalletError('A body needs method POST.');
    if (i.body !== undefined && Buffer.byteLength(i.body) > 64 * 1024) throw new AgentWalletError('The body is over 64 KiB.');
    const limits = { maxBytes: Math.min(Math.max(i.maxResponseBytes ?? 256 * 1024, 1024), 1024 * 1024), timeoutMs: Math.min(Math.max(i.timeoutMs ?? 15_000, 1_000), 30_000) };

    const first = await send(url, i, {}, { ...limits, maxBytes: Math.max(limits.maxBytes, 64 * 1024) });
    if (first.status !== 402) return respond(first, { paid: false });
    const req = parsePaymentRequired(first.headers, first.body.toString('utf8'));
    if (!req) return j({ ok: false, refused: 'unreadable payment request', reason: 'The server answered 402 without x402 payment requirements this tool can read.', status: 402 });
    const pick = choosePaymentOption(req);
    const opt = pick.option;
    if (!opt) return j({ ok: false, refused: 'no payable option', reason: `None of the server's payment options can be paid from an Omega agent wallet: ${pick.why.join('; ')}.` });
    if (opt.resource) {
      let ro: string | null = null;
      try {
        ro = new URL(opt.resource).origin;
      } catch {
        ro = null;
      }
      if (ro !== url.origin) return j({ ok: false, refused: 'resource mismatch', reason: `The payment request is for ${opt.resource}, not for ${url.origin}.` });
    }
    if (opt.amount > maxAmount) return j({ ok: false, refused: 'over maxAmount', reason: `The server asks ${usdc(opt.amount)}; this call allows at most ${usdc(maxAmount)}.` });

    const client = o.clientFor(PAY_CHAIN_ID);
    const factory = o.factoryFor(PAY_CHAIN_ID);
    const s = await readAgentWallet(client, PAY_CHAIN_ID, wallet, factory);
    if (!s.recipients.some((r) => r.toLowerCase() === opt.payTo.toLowerCase())) return j({ ok: false, refused: 'payee not allowlisted', reason: `${opt.payTo} is not on this wallet's recipient allowlist. Only the owner can add it (omega_agent_wallet_build setRecipient) after checking who it is.` });
    const agents = listAgentKeys(o.env);
    const agent = i.agent ? agents.find((a) => a.toLowerCase() === i.agent!.toLowerCase()) : agents.length === 1 ? agents[0] : undefined;
    if (!agent) throw new AgentSignerError(i.agent ? `No local agent key for ${i.agent}.` : 'Say which local agent key with agent (or create one).');
    const key = createHash('sha256').update([url.origin + url.pathname, wallet, opt.payTo, opt.asset, opt.amount.toString()].join('|').toLowerCase()).digest('hex').slice(0, 32);

    return o.exclusive(async () => {
      // A payment for the same request that the server has not accepted yet is reused, never paid twice.
      const prior = o.store.read().payments.filter((p) => p.key === key && (p.status === 'signed' || p.status === 'paid') && now() - p.at < 60 * 60_000).pop();
      let hash: Hex | undefined;
      let reused = false;
      if (prior) {
        const r = await resolveSigned(client, { hash: prior.hash, agent: prior.agent, nonce: prior.nonce });
        if (r.state === 'mined' && r.receipt.status === 'success') {
          hash = prior.hash;
          reused = true;
          mark(prior.hash, 'paid');
        } else if (r.state === 'pending' || (r.state === 'unknown' && prior.raw)) {
          if (r.state === 'unknown') await broadcastSigned(client, prior.raw!);
          const rc = await waitMined(client, prior.hash, o.receiptTimeoutMs ?? 60_000);
          if (!rc) return j({ ok: false, refused: 'payment pending', reason: `An earlier payment for this request (${prior.hash}) is not mined yet. Try again in a minute; it will not be paid twice.`, hash: prior.hash });
          if (rc.status === 'success') {
            hash = prior.hash;
            reused = true;
            mark(prior.hash, 'paid');
          } else mark(prior.hash, 'failed', 'reverted');
        } else mark(prior.hash, 'failed', r.state === 'mined' ? 'reverted' : 'never mined');
      }
      if (!hash) {
        const calls = [{ target: USDC_BASE, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [opt.payTo, opt.amount] }) }];
        const signed = await signAgentBatch(client, { chainId: PAY_CHAIN_ID, wallet, calls, factory, env: o.env, agent }, (_a, v) => usdc(v));
        if (!signed.ok) return j({ ok: false, refused: signed.refused, reason: signed.reason });
        o.store.update((st) => void st.payments.push({ key, url: url.origin + url.pathname, chainId: PAY_CHAIN_ID, wallet, agent: signed.agent, payTo: opt.payTo, asset: opt.asset, amount: opt.amount.toString(), status: 'signed', hash: signed.hash, raw: signed.raw, nonce: signed.nonce, at: now() }));
        const b = await broadcastSigned(client, signed.raw);
        if (!b.ok) {
          mark(signed.hash, 'failed', b.reason);
          return j({ ok: false, refused: 'payment not sent', reason: b.reason });
        }
        const rc = await waitMined(client, signed.hash, o.receiptTimeoutMs ?? 60_000);
        if (!rc) return j({ ok: false, refused: 'payment pending', reason: `The payment ${signed.hash} is not mined yet. Call again with the same request; it will not be paid twice.`, hash: signed.hash });
        if (rc.status !== 'success') {
          mark(signed.hash, 'failed', 'reverted');
          return j({ ok: false, refused: 'payment reverted', reason: 'The USDC transfer reverted on chain; nothing was paid.', hash: signed.hash });
        }
        mark(signed.hash, 'paid');
        hash = signed.hash;
      }
      const proof = paymentProofHeader(req, opt, { hash, from: wallet });
      let res: HttpResponse & { finalUrl: string };
      try {
        res = await send(url, i, { [proof.name]: proof.value }, limits);
      } catch (e) {
        return j({ ok: false, refused: 'paid, retry failed', reason: `Paid ${usdc(opt.amount)} (${hash}), but the retry failed: ${sanitizeError(e)}. Calling again reuses this payment.`, hash });
      }
      const accepted = res.status !== 402;
      if (accepted) mark(hash, 'accepted');
      return respond(res, {
        ok: accepted,
        paid: { amount: usdc(opt.amount), payTo: opt.payTo, transaction: hash, chainId: PAY_CHAIN_ID, reusedEarlierPayment: reused, method: TRANSFER_METHOD },
        settlement: decodeSettlement(res.headers),
        ...(accepted ? {} : { refused: 'proof not accepted', reason: 'The server still answers 402 after the on-chain payment. It may only accept signed authorizations (EIP-3009), which a contract wallet cannot give. The payment is recorded and is reused if this request is made again within an hour.' }),
      });
    });
  }

  function mark(hash: Hex, status: 'paid' | 'accepted' | 'failed', reason?: string) {
    o.store.update((st) => {
      const p = st.payments.find((x) => x.hash === hash);
      if (!p) return;
      p.status = status;
      if (status !== 'failed') delete p.raw;
      if (reason) p.reason = reason.slice(0, 200);
    });
  }

  return { payRequest };
}
