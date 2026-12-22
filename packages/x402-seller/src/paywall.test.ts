import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll } from 'vitest';
import {
  acceptOmegaStablecoins,
  b64decodeJson,
  b64encodeJson,
  createPaywall,
  directTransfer,
  OMEGA_FACILITATOR_URL,
  paywallFetch,
  paywallNode,
  PaywallConfigError,
  toBaseUnits,
  usdcOnBase,
  usdgOnRobinhood,
  withDirectTransfer,
  type PaymentRequirements,
} from './index.ts';

const PAY_TO = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const PAYER = '0x70997970C51812dc3A010C7d01b50e20d17dc79C';
const TX = '0x' + 'ab'.repeat(32);

type Call = { path: string; body: { x402Version: number; paymentPayload: Record<string, unknown>; paymentRequirements: Record<string, unknown> }; auth: string | null };

/** A fake facilitator behind `fetch`. */
function fakeFacilitator(o: { verify?: (c: Call) => unknown; settle?: (c: Call) => unknown; status?: number; raw?: string; hang?: boolean } = {}) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const c: Call = { path: url.pathname, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get('authorization') };
    calls.push(c);
    if (o.hang) {
      await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    if (o.raw !== undefined) return new Response(o.raw, { status: o.status ?? 200 });
    const body = c.path === '/verify' ? (o.verify?.(c) ?? { isValid: true, payer: PAYER }) : (o.settle?.(c) ?? { success: true, transaction: '0x' + '11'.repeat(32), network: c.body.paymentRequirements.network, payer: PAYER });
    return new Response(JSON.stringify(body), { status: o.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

const accepts = acceptOmegaStablecoins({ payTo: PAY_TO, price: '0.01' });

const v2Header = (r: PaymentRequirements, payload: Record<string, unknown> = { signature: '0x' + '22'.repeat(65), authorization: { from: PAYER, to: r.payTo, value: r.amount, validAfter: '0', validBefore: '9999999999', nonce: '0x' + '33'.repeat(32) } }) =>
  b64encodeJson({ x402Version: 2, resource: { url: 'https://api.example.com/data' }, accepted: r, payload });
const v1Header = (network: string, payload: Record<string, unknown>) => b64encodeJson({ x402Version: 1, scheme: 'exact', network, payload });

describe('requirements helpers', () => {
  it('USDC on Base and USDG on Robinhood Chain, with their EIP-712 domains, and direct-transfer twins', () => {
    expect(usdcOnBase({ payTo: PAY_TO, price: '0.01' })).toEqual({ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } });
    expect(usdgOnRobinhood({ payTo: PAY_TO, amount: 2500n })).toMatchObject({ network: 'eip155:4663', amount: '2500', asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', extra: { name: 'Global Dollar', version: '1' } });
    expect(directTransfer(usdcOnBase({ payTo: PAY_TO, price: '1' })).extra.assetTransferMethod).toBe('direct-transfer');
    expect(accepts).toHaveLength(4);
    expect(accepts.map((a) => `${a.network}:${a.extra.assetTransferMethod ?? 'eip3009'}`)).toEqual(['eip155:8453:eip3009', 'eip155:4663:eip3009', 'eip155:8453:direct-transfer', 'eip155:4663:direct-transfer']);
    expect(withDirectTransfer(withDirectTransfer([usdcOnBase({ payTo: PAY_TO, price: '1' })]))).toHaveLength(3);
    expect(acceptOmegaStablecoins({ payTo: PAY_TO, price: '1', directTransfer: false })).toHaveLength(2);
  });

  it('strict prices and addresses', () => {
    expect(toBaseUnits('0.000001')).toBe('1');
    expect(toBaseUnits('12.5')).toBe('12500000');
    for (const bad of ['0.0000001', '1e3', '-1', '', '1.', ' ']) expect(() => toBaseUnits(bad), bad).toThrow(PaywallConfigError);
    expect(() => usdcOnBase({ payTo: '0x123', price: '1' })).toThrow(PaywallConfigError);
    expect(() => usdcOnBase({ payTo: PAY_TO })).toThrow(PaywallConfigError);
    expect(() => usdcOnBase({ payTo: PAY_TO, price: '0' })).toThrow(PaywallConfigError);
    expect(() => createPaywall({ accepts, facilitatorUrl: 'http://evil.example' })).toThrow(PaywallConfigError);
    expect(() => createPaywall({ accepts: [] })).toThrow(PaywallConfigError);
    expect(OMEGA_FACILITATOR_URL).toMatch(/^https:\/\//);
  });

  it('base64 JSON round trip, URL-safe and unpadded input, bounded', () => {
    const v = { a: 'å', b: [1, 2] };
    expect(b64decodeJson(b64encodeJson(v))).toEqual(v);
    expect(b64decodeJson(b64encodeJson(v).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'))).toEqual(v);
    expect(() => b64decodeJson('x'.repeat(40_000))).toThrow();
    expect(() => b64decodeJson('not base64!')).toThrow();
  });
});

describe('paywallFetch', () => {
  it('402 without payment: PAYMENT-REQUIRED (v2, both chains) and a v1 body', async () => {
    const fac = fakeFacilitator();
    const h = paywallFetch({ accepts, fetch: fac.fetch, description: 'Market data', serviceName: 'Example' }, () => Response.json({ secret: 'paid-content-xyz' }));
    const r = await h(new Request('https://api.example.com/data'));
    expect(r.status).toBe(402);
    const pr = b64decodeJson(r.headers.get('payment-required')!) as { x402Version: number; accepts: PaymentRequirements[]; resource: { url: string; serviceName: string } };
    expect(pr.x402Version).toBe(2);
    expect(pr.resource).toMatchObject({ url: 'https://api.example.com/data', serviceName: 'Example', description: 'Market data' });
    expect(pr.accepts).toEqual(accepts);
    const body = await r.json();
    expect(body.x402Version).toBe(1);
    expect(body.accepts.map((a: { network: string }) => a.network)).toEqual(['base', 'robinhood', 'base', 'robinhood']);
    expect(body.accepts[0]).toMatchObject({ maxAmountRequired: '10000', resource: 'https://api.example.com/data', payTo: PAY_TO });
    expect(JSON.stringify(body)).not.toContain('paid-content-xyz');
    expect(fac.calls).toHaveLength(0);
  });

  it('v2 payment: verify → handler → settle → body with PAYMENT-RESPONSE; the facilitator sees the offered requirement', async () => {
    const fac = fakeFacilitator();
    let seen: unknown;
    const h = paywallFetch({ accepts, fetch: fac.fetch, facilitatorToken: 'tok' }, (_req, p) => {
      seen = p;
      return Response.json({ secret: 'paid-content-xyz' });
    });
    const r = await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[1]!) } }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ secret: 'paid-content-xyz' });
    expect(b64decodeJson(r.headers.get('payment-response')!)).toMatchObject({ success: true, network: 'eip155:4663', payer: PAYER });
    expect(fac.calls.map((c) => c.path)).toEqual(['/verify', '/settle']);
    expect(fac.calls[0]!.body.x402Version).toBe(2);
    expect(fac.calls[0]!.body.paymentRequirements).toEqual(accepts[1]);
    expect(fac.calls[0]!.auth).toBe('Bearer tok');
    expect(seen).toMatchObject({ version: 2, payer: PAYER, requirement: accepts[1] });
  });

  it('v1 payment (X-PAYMENT, direct-transfer): v1 requirements to the facilitator, X-PAYMENT-RESPONSE back', async () => {
    const fac = fakeFacilitator();
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => new Response('paid text'));
    const r = await h(new Request('https://api.example.com/data', { headers: { 'x-payment': v1Header('base', { transaction: TX, from: PAYER, to: PAY_TO, value: '10000', asset: accepts[0]!.asset, assetTransferMethod: 'direct-transfer' }) } }));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('paid text');
    expect(r.headers.get('x-payment-response')).toBeTruthy();
    expect(r.headers.get('payment-response')).toBeNull();
    const sent = fac.calls[0]!.body;
    expect(sent.x402Version).toBe(1);
    expect(sent.paymentRequirements).toMatchObject({ network: 'base', maxAmountRequired: '10000', extra: { assetTransferMethod: 'direct-transfer' }, resource: 'https://api.example.com/data' });
  });

  it('settle failure: 402 with the failure, the paid body is not delivered', async () => {
    const fac = fakeFacilitator({ settle: () => ({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'eip155:8453' }) });
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => Response.json({ secret: 'paid-content-xyz' }));
    const r = await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } }));
    expect(r.status).toBe(402);
    expect(await r.text()).not.toContain('paid-content-xyz');
    expect(b64decodeJson(r.headers.get('payment-response')!)).toMatchObject({ success: false, errorReason: 'insufficient_funds' });
    expect(r.headers.get('payment-required')).toBeTruthy();
  });

  it('settlement_pending is a failure too (body withheld, hash passed on)', async () => {
    const fac = fakeFacilitator({ settle: () => ({ success: false, errorReason: 'settlement_pending', transaction: TX, network: 'eip155:8453' }) });
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => Response.json({ secret: 'paid-content-xyz' }));
    const r = await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } }));
    expect(r.status).toBe(402);
    expect(b64decodeJson(r.headers.get('payment-response')!)).toMatchObject({ errorReason: 'settlement_pending', transaction: TX });
  });

  it('verify refusal: 402 with the reason, handler not run, nothing settled', async () => {
    const fac = fakeFacilitator({ verify: () => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature' }) });
    let ran = false;
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => {
      ran = true;
      return new Response('x');
    });
    const r = await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } }));
    expect(r.status).toBe(402);
    expect((await r.json()).error).toContain('invalid_exact_evm_payload_signature');
    expect(ran).toBe(false);
    expect(fac.calls.map((c) => c.path)).toEqual(['/verify']);
  });

  it('a payment for terms not offered (cheaper, other payee, other network, other method) never reaches the facilitator', async () => {
    const fac = fakeFacilitator();
    const h = paywallFetch({ accepts: [usdcOnBase({ payTo: PAY_TO, price: '0.01' })], fetch: fac.fetch }, () => new Response('x'));
    const base = accepts[0]!;
    for (const tampered of [{ ...base, amount: '1' }, { ...base, payTo: PAYER }, { ...base, network: 'eip155:1' }, directTransfer(base)]) {
      const r = await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(tampered) } }));
      expect(r.status).toBe(402);
    }
    for (const junk of ['%%%', b64encodeJson([1]), b64encodeJson({ x402Version: 3 }), 'eyJ4']) {
      expect((await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': junk } }))).status, junk).toBe(402);
    }
    // v1 for a chain not offered, and v1 eip3009 to another payee
    expect((await h(new Request('https://api.example.com/data', { headers: { 'x-payment': v1Header('robinhood', { signature: '0x', authorization: { to: PAY_TO } }) } }))).status).toBe(402);
    expect((await h(new Request('https://api.example.com/data', { headers: { 'x-payment': v1Header('base', { signature: '0x', authorization: { to: PAYER } }) } }))).status).toBe(402);
    expect(fac.calls).toHaveLength(0);
  });

  it('handler errors are passed through and not charged; a throwing handler is a 500, not charged', async () => {
    const fac = fakeFacilitator();
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => new Response('nope', { status: 404 }));
    expect((await h(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } }))).status).toBe(404);
    const t = paywallFetch({ accepts, fetch: fac.fetch }, () => {
      throw new Error('boom');
    });
    expect((await t(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } }))).status).toBe(500);
    expect(fac.calls.filter((c) => c.path === '/settle')).toHaveLength(0);
  });

  it('facilitator down, slow, oversized or garbage: 503 before the handler, 502 at settle; nothing delivered', async () => {
    const req = () => new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } });
    for (const fac of [fakeFacilitator({ status: 500, raw: 'err' }), fakeFacilitator({ raw: 'x'.repeat(100_000) }), fakeFacilitator({ raw: 'not json' }), fakeFacilitator({ hang: true })]) {
      const h = paywallFetch({ accepts, fetch: fac.fetch, verifyTimeoutMs: 50 }, () => new Response('secret'));
      const r = await h(req());
      expect(r.status).toBe(503);
      expect(await r.text()).not.toContain('secret');
    }
    let n = 0;
    const flaky = (async (i: string | URL | Request, init?: RequestInit) => {
      if (n++ === 0) return Response.json({ isValid: true, payer: PAYER });
      throw new Error('down');
    }) as typeof fetch;
    const h = paywallFetch({ accepts, fetch: flaky }, () => new Response('secret'));
    const r = await h(req());
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('secret');
  });

  it('accepts can depend on the request; resourceUrl overrides the request URL', async () => {
    const fac = fakeFacilitator();
    const h = paywallFetch({ accepts: (r) => [usdcOnBase({ payTo: PAY_TO, price: new URL(r.url).pathname === '/big' ? '1' : '0.01' })], resourceUrl: 'https://public.example.com/x', fetch: fac.fetch }, () => new Response('x'));
    const pr = b64decodeJson((await h(new Request('http://internal:8080/big'))).headers.get('payment-required')!) as { accepts: PaymentRequirements[]; resource: { url: string } };
    expect(pr.accepts[0]!.amount).toBe('1000000');
    expect(pr.resource.url).toBe('https://public.example.com/x');
  });
});

describe('paywallNode', () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  async function serve(handler: Parameters<typeof createServer>[1]) {
    const s = createServer(handler);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    servers.push(s);
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it('402, then a paid JSON response with PAYMENT-RESPONSE; settle failure withholds the body', async () => {
    const fac = fakeFacilitator();
    const url = await serve(paywallNode({ accepts, fetch: fac.fetch, publicOrigin: 'https://api.example.com' }, (_req, p) => ({ body: { secret: 'paid-content-xyz', payer: p.payer } })));
    const first = await fetch(url + '/data');
    expect(first.status).toBe(402);
    expect((b64decodeJson(first.headers.get('payment-required')!) as { resource: { url: string } }).resource.url).toBe('https://api.example.com/data');
    const paid = await fetch(url + '/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } });
    expect(paid.status).toBe(200);
    expect(paid.headers.get('content-type')).toContain('application/json');
    expect(await paid.json()).toEqual({ secret: 'paid-content-xyz', payer: PAYER });
    expect(paid.headers.get('payment-response')).toBeTruthy();

    const failing = fakeFacilitator({ settle: () => ({ success: false, errorReason: 'invalid_transaction_state', transaction: '', network: 'eip155:8453' }) });
    const url2 = await serve(paywallNode({ accepts, fetch: failing.fetch }, () => ({ body: 'secret' })));
    const r = await fetch(url2 + '/data', { headers: { 'payment-signature': v2Header(accepts[0]!) } });
    expect(r.status).toBe(402);
    expect(await r.text()).not.toContain('secret');
  });
});

describe('X402-S1 / X402-S2 one payment, one delivery', () => {
  it('the same payment header sent twice at once runs the handler once; the second request gets a 402', async () => {
    let settled = 0;
    const fac = fakeFacilitator({ settle: (c) => (settled++ === 0 ? { success: true, transaction: '0x' + '11'.repeat(32), network: c.body.paymentRequirements.network, payer: PAYER } : { success: false, errorReason: 'invalid_transaction_state', transaction: '', network: '' }) });
    let runs = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h = paywallFetch({ accepts, fetch: fac.fetch }, async () => {
      runs++;
      await gate; // a POST handler with a side effect, still working when the copy arrives
      return Response.json({ sent: true });
    });
    const hdr = { 'payment-signature': v2Header(accepts[0]!) };
    const first = h(new Request('https://api.example.com/data', { method: 'POST', headers: hdr }));
    await new Promise((r) => setTimeout(r, 10));
    const second = await h(new Request('https://api.example.com/data', { method: 'POST', headers: hdr }));
    open();
    // Before the fix both verified (nothing settled yet) and the side effect ran twice for one payment.
    expect(second.status).toBe(402);
    expect((await first).status).toBe(200);
    expect(runs).toBe(1);
    // Released after settle: a later reuse reaches the facilitator, which refuses the spent payment.
    expect((await h(new Request('https://api.example.com/data', { method: 'POST', headers: hdr }))).status).toBe(402);
    expect(runs).toBe(2);
  });

  it('a payment whose handler failed is released for a retry; paid answers are private, no-store unless the handler says otherwise', async () => {
    const fac = fakeFacilitator();
    let fail = true;
    const h = paywallFetch({ accepts, fetch: fac.fetch }, () => (fail ? new Response('busy', { status: 503 }) : Response.json({ ok: 1 })));
    const hdr = { 'payment-signature': v2Header(accepts[0]!) };
    expect((await h(new Request('https://api.example.com/data', { headers: hdr }))).status).toBe(503);
    fail = false;
    const ok = await h(new Request('https://api.example.com/data', { headers: hdr }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    const custom = paywallFetch({ accepts, fetch: fac.fetch }, () => new Response('x', { headers: { 'cache-control': 'private, max-age=60' } }));
    expect((await custom(new Request('https://api.example.com/data', { headers: { 'payment-signature': v2Header(accepts[0]!, { signature: '0x' + '22'.repeat(65), authorization: { from: PAYER, to: PAY_TO, value: accepts[0]!.amount, validAfter: '0', validBefore: '9999999999', nonce: '0x' + '44'.repeat(32) } }) } }))).headers.get('cache-control')).toBe('private, max-age=60');
  });
});
