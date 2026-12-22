/**
 * Red-team regression tests for the x402 facilitator server. In-process servers on ephemeral ports over in-memory
 * chains; no network beyond loopback. Each block names the attack it covers.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { directBody, eip3009Body, OTHER, PAYER, requirements, SELLER, serve, setup } from './testkit.ts';

const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) });

describe('X402-01 request size and shape', () => {
  it('413 for a body over the limit (declared or streamed), and keeps serving', async () => {
    const { url } = await serve({ maxBodyBytes: 2048 });
    expect((await post(url, '/verify', 'x'.repeat(4096))).status).toBe(413);
    const u = new URL(url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: '/settle', method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      for (let i = 0; i < 8; i++) req.write('x'.repeat(1024));
      req.end();
    });
    expect(status).toBe(413);
    expect((await fetch(url + '/health')).status).toBe(200);
  });

  it('400 for broken JSON and non-objects, 415 for other content types, 414 for long URIs, 405 and 404', async () => {
    const { url } = await serve();
    expect((await post(url, '/verify', '{"x402Version":')).status).toBe(400);
    for (const b of ['null', '[]', '"x"', '7']) expect((await post(url, '/verify', b)).status, b).toBe(400);
    expect((await post(url, '/verify', '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await fetch(url + '/verify?' + 'a'.repeat(3000), { method: 'POST' })).status).toBe(414);
    expect((await fetch(url + '/verify')).status).toBe(405);
    expect((await post(url, '/supported', {})).status).toBe(405);
    expect((await fetch(url + '/admin')).status).toBe(404);
    const r = await post(url, '/verify', { x402Version: 2 });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ isValid: false, invalidReason: 'invalid_payment_requirements' });
  });
});

describe('X402-02 who may call', () => {
  it('421 for an unknown Host (health answers any host); 403 for browser requests', async () => {
    const { url } = await serve({ allowedHosts: ['x402.omegavault.tech'] });
    expect((await fetch(url + '/supported')).status).toBe(421);
    expect((await fetch(url + '/health')).status).toBe(200);
    const u = new URL(url);
    const ok = await new Promise<number>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: '/supported', headers: { host: 'x402.omegavault.tech' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(ok).toBe(200);
    const { url: open } = await serve();
    expect((await post(open, '/verify', {}, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('bearer token: 401 without or with a wrong one, accepted with the right one', async () => {
    const token = 'seller-token-0123456789abcdef';
    const { url, base } = (await serve({ authToken: token })) as Awaited<ReturnType<typeof serve>> & { base: ReturnType<typeof setup>['base'] };
    const body = await eip3009Body(base, 2);
    expect((await post(url, '/verify', body)).status).toBe(401);
    expect((await post(url, '/settle', body, { authorization: 'Bearer wrong-token-0123456789abcdef' })).status).toBe(401);
    const r = await post(url, '/verify', body, { authorization: `Bearer ${token}` });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ isValid: true, payer: PAYER.address });
    expect((await fetch(url + '/supported')).status).toBe(200);
  });

  it('429 with Retry-After past the rate limit; settles cost more', async () => {
    const { url } = await serve({ rateLimitRps: 0.001, rateLimitBurst: 5, settleCost: 4 });
    expect((await post(url, '/settle', {})).status).toBe(400);
    expect((await post(url, '/verify', {})).status).toBe(400);
    const r = await post(url, '/settle', {});
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('X402-03 replays and tampering over HTTP', () => {
  it('a settled authorization or transaction cannot be settled again; tampered terms are refused', async () => {
    const s = setup();
    const { url } = await serve({ facilitator: s.f });
    const body = await eip3009Body(s.base, 2);
    const first = await (await post(url, '/settle', body)).json();
    expect(first).toMatchObject({ success: true, payer: PAYER.address, network: 'eip155:8453' });
    const again = await (await post(url, '/settle', body)).json();
    expect(again.success).toBe(false);
    const hash = s.hood.addTransfer({ from: PAYER.address, to: SELLER, value: 10_000n });
    const d = directBody(4663, 2, hash);
    expect((await (await post(url, '/settle', d)).json()).success).toBe(true);
    expect(await (await post(url, '/settle', d)).json()).toMatchObject({ success: false, errorReason: 'invalid_transaction_state' });
    // Same payment re-pointed at another payee / a lower price by a middleman.
    const other = await eip3009Body(s.base, 2);
    const repointed = { ...other, paymentRequirements: { ...other.paymentRequirements, payTo: OTHER.address }, paymentPayload: { ...other.paymentPayload, accepted: { ...other.paymentRequirements, payTo: OTHER.address } } };
    expect((await (await post(url, '/verify', repointed)).json()).invalidReason).toBe('invalid_exact_evm_payload_recipient_mismatch');
    const cheaper = { ...other, paymentRequirements: { ...other.paymentRequirements, amount: '1' }, paymentPayload: { ...other.paymentPayload, accepted: { ...other.paymentRequirements, amount: '1' } } };
    expect((await (await post(url, '/verify', cheaper)).json()).invalidReason).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
  });

  it('concurrent settles over HTTP: one success', async () => {
    const s = setup();
    s.base.sendDelayMs = 20;
    const { url } = await serve({ facilitator: s.f });
    const body = await eip3009Body(s.base, 2);
    const rs = await Promise.all(Array.from({ length: 6 }, () => post(url, '/settle', body).then((r) => r.json())));
    expect(rs.filter((r) => r.success)).toHaveLength(1);
    expect(s.base.sent).toHaveLength(1);
  });
});

describe('X402-04 secrets stay out of logs and answers', () => {
  it('the access log holds no body, signature, address or nonce', async () => {
    const lines: string[] = [];
    const s = setup();
    const { url } = await serve({ facilitator: s.f, log: (l) => lines.push(JSON.stringify(l)) });
    const body = await eip3009Body(s.base, 2);
    await post(url, '/verify', body);
    await post(url, '/settle', body);
    const all = lines.join('\n').toLowerCase();
    expect(all).toContain('"route":"/settle"');
    expect(all).toContain('"network":"eip155:8453"');
    for (const secret of [PAYER.address, SELLER, body.auth.nonce, (body.paymentPayload.payload as { signature: string }).signature]) expect(all).not.toContain(secret.toLowerCase());
  });

  it('refuses to start without a key unless verify-only, and never prints the key or RPC URL', () => {
    const main = fileURLToPath(new URL('./main.ts', import.meta.url));
    const base = { PATH: process.env.PATH, X402_PORT: '1' };
    const noKey = spawnSync(process.execPath, [main], { env: base, encoding: 'utf8', timeout: 20_000 });
    expect(noKey.status).toBe(1);
    expect(noKey.stderr).toContain('X402_FACILITATOR_PRIVATE_KEY is not set');
    const badKey = spawnSync(process.execPath, [main], { env: { ...base, X402_FACILITATOR_PRIVATE_KEY: '0xnotakey-secretvalue' }, encoding: 'utf8', timeout: 20_000 });
    expect(badKey.status).toBe(1);
    expect(badKey.stderr + badKey.stdout).not.toContain('secretvalue');
    const badRpc = spawnSync(process.execPath, [main], { env: { ...base, X402_VERIFY_ONLY: '1', X402_RPC_8453: 'not a url apikey-123' }, encoding: 'utf8', timeout: 20_000 });
    expect(badRpc.status).toBe(1);
    expect(badRpc.stderr + badRpc.stdout).not.toContain('apikey-123');
  }, 60_000);
});

describe('X402-05 gas drain through an open facilitator', () => {
  it('an open facilitator settles dust between two addresses of one caller (each settle spends the settlement account gas); a payTo allowlist refuses it before any transaction', async () => {
    // The attacker holds PAYER and OTHER: every settle moves its own 1 base unit back and forth, the facilitator pays.
    const open = setup();
    const c = open.chain(8453);
    const loop = await eip3009Body(c, 2, { req: requirements(8453, 2, { amount: 1n, payTo: OTHER.address }), auth: { to: OTHER.address, value: 1n } });
    expect((await open.f.settle(loop)).success).toBe(true);
    expect(c.sent).toHaveLength(1);

    const guarded = setup({ allowedPayTo: [SELLER] });
    const g = guarded.chain(8453);
    const again = await eip3009Body(g, 2, { req: requirements(8453, 2, { amount: 1n, payTo: OTHER.address }), auth: { to: OTHER.address, value: 1n } });
    expect(await guarded.f.verify(again)).toMatchObject({ isValid: false, invalidReason: 'invalid_payment_requirements' });
    expect(await guarded.f.settle(again)).toMatchObject({ success: false, errorReason: 'invalid_payment_requirements' });
    expect(g.sent).toHaveLength(0);
    // The listed seller is still served, on either chain.
    expect((await guarded.f.settle(await eip3009Body(g, 2))).success).toBe(true);
    expect((await guarded.f.settle(await eip3009Body(guarded.chain(4663), 1))).success).toBe(true);
    expect(guarded.f.restrictedPayTo).toBe(true);
    expect(() => setup({ allowedPayTo: ['seller.eth'] })).toThrow(/20-byte/);
  });

  it('main warns when it settles for anyone and any payee, and rejects a malformed X402_ALLOWED_PAY_TO', () => {
    const main = fileURLToPath(new URL('./main.ts', import.meta.url));
    const base = { PATH: process.env.PATH, X402_PORT: '1', X402_FACILITATOR_PRIVATE_KEY: '0x' + '11'.repeat(32) };
    const bad = spawnSync(process.execPath, [main], { env: { ...base, X402_ALLOWED_PAY_TO: 'nope' }, encoding: 'utf8', timeout: 20_000 });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('X402_ALLOWED_PAY_TO');
    const open = spawnSync(process.execPath, [main], { env: base, encoding: 'utf8', timeout: 20_000 });
    expect(open.stderr).toContain('ANY caller and ANY payTo');
    const listed = spawnSync(process.execPath, [main], { env: { ...base, X402_ALLOWED_PAY_TO: SELLER }, encoding: 'utf8', timeout: 20_000 });
    expect(listed.stderr).not.toContain('ANY caller');
  }, 60_000);
});
