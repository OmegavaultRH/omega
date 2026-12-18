import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import {
  CONTEXT_DOMAIN,
  computeContext,
  createLogger,
  createRelayer,
  createServer,
  memoryStore,
  redact,
  sha256Hex,
  sqliteStore,
  RELAY_MARGIN_PRODUCT,
  type RelayerChain,
} from './index.ts';

const POOL = getAddress('0x5FbDB2315678afecb367f032d93F642f64180aa3');
const OTHER_POOL = getAddress('0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512');
const PROCESSOR = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const FEE_RECIPIENT = PROCESSOR;
const RECIPIENT = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const SCOPE = 12345n;
const TOKEN = 'test-token-aaaaaaaaaaaaaaaa';
const OTHER_TOKEN = 'test-token-bbbbbbbbbbbbbbbb';
const EXPIRED_TOKEN = 'test-token-cccccccccccccccc';
const NOW = 1_800_000_000_000;

function fakeChain(over: Partial<RelayerChain> = {}) {
  const calls = { send: 0, simulate: 0 };
  const spent = new Set<bigint>();
  const chain: RelayerChain = {
    chainId: async () => 31337,
    isAnvil: async () => true,
    poolScope: async () => SCOPE,
    isSpent: async (_p, n) => spent.has(n),
    simulate: async () => {
      calls.simulate++;
      return { ok: true };
    },
    send: async () => {
      calls.send++;
      return `0x${'ab'.repeat(32)}`;
    },
    ...over,
  };
  return { chain, calls, spent };
}

const ADAPTER = getAddress('0x00000000000000000000000000000000000a0021');
const ACTION_TOKEN = 'test-token-dddddddddddddddd';

function body(o: { relayFee?: bigint; nullifier?: bigint; value?: bigint; chainId?: number; pool?: string; processor?: string; feeRecipient?: string; contextFee?: bigint; recipient?: string; data?: `0x${string}`; contextData?: `0x${string}` } = {}) {
  // Shielded actions pay at least 3× the pool minimum (actionFeePct default 300: 500 → 1500).
  const relayFee = o.relayFee ?? (o.data && o.data !== '0x' ? 1500n : 1000n);
  const data = o.data ?? '0x';
  const w = { processor: (o.processor ?? PROCESSOR) as `0x${string}`, recipient: (o.recipient ?? RECIPIENT) as `0x${string}`, feeRecipient: (o.feeRecipient ?? FEE_RECIPIENT) as `0x${string}`, relayFee, data };
  const ctx = computeContext(31337, (o.pool ?? POOL) as `0x${string}`, SCOPE, { ...w, relayFee: o.contextFee ?? relayFee, data: o.contextData ?? data });
  return {
    chainId: o.chainId ?? 31337,
    pool: o.pool ?? POOL,
    withdrawal: { ...w, relayFee: relayFee.toString() },
    proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
    publicSignals: ['111', (o.nullifier ?? 999n).toString(), (o.value ?? 10n ** 18n).toString(), '222', '333', ctx.toString()],
  };
}

let server: Server | undefined;
const logs: string[] = [];
afterEach(() => {
  server?.close();
  server = undefined;
  logs.length = 0;
});

async function start(chainOver: Partial<RelayerChain> = {}, opts: { tokenRate?: number; ipRate?: number; maxBody?: number; actionRate?: number; feeConfig?: string } = {}) {
  const fc = fakeChain(chainOver);
  const log = createLogger((l) => logs.push(l));
  const relayer = createRelayer(
    {
      poolAllowlist: [POOL, OTHER_POOL],
      processor: PROCESSOR,
      feeRecipient: FEE_RECIPIENT,
      minFee: 500n,
      tokens: [
        { hash: sha256Hex(TOKEN), pools: [POOL], action: 'withdraw', expiresAt: NOW / 1000 + 3600 },
        { hash: sha256Hex(OTHER_TOKEN), pools: [OTHER_POOL], action: 'withdraw', expiresAt: NOW / 1000 + 3600 },
        { hash: sha256Hex(EXPIRED_TOKEN), pools: [POOL], action: 'withdraw', expiresAt: NOW / 1000 - 1 },
        { hash: sha256Hex(ACTION_TOKEN), pools: [POOL], action: 'withdraw', actions: true, expiresAt: NOW / 1000 + 3600 },
      ],
      actionAdapters: [ADAPTER],
      ...(opts.feeConfig ? { feeConfig: opts.feeConfig } : {}),
      now: () => NOW,
    },
    fc.chain,
    memoryStore(),
    log,
  );
  server = createServer(relayer, log, { tokenRateLimitPerMin: opts.tokenRate ?? 100, ipRateLimitPerMin: opts.ipRate ?? 1000, maxBodyBytes: opts.maxBody ?? 16 * 1024, actionRateLimitPerMin: opts.actionRate ?? 100, now: () => NOW });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (b: unknown, token: string | null = TOKEN, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: typeof b === 'string' ? b : JSON.stringify(b),
    });
  return { ...fc, base, post };
}

async function err(r: Response) {
  const j = (await r.json()) as { error: { code: string; message: string; requestId: string } };
  expect(j.error.requestId).toMatch(/[0-9a-f-]{36}/);
  return j.error.code;
}

describe('context binding (TS mirror of PrivacyPoolBase.computeContext)', () => {
  it('matches cast-generated vectors', () => {
    const v = JSON.parse(readFileSync(new URL('../test-vectors/context.json', import.meta.url), 'utf8')) as {
      contextDomain: string;
      vectors: { chainId: number; pool: `0x${string}`; scope: string; processor: `0x${string}`; recipient: `0x${string}`; feeRecipient: `0x${string}`; relayFee: string; data: `0x${string}`; context: string }[];
    };
    expect(v.contextDomain).toBe(CONTEXT_DOMAIN);
    expect(v.vectors.length).toBeGreaterThanOrEqual(5);
    for (const x of v.vectors) {
      expect(computeContext(x.chainId, x.pool, BigInt(x.scope), { processor: x.processor, recipient: x.recipient, feeRecipient: x.feeRecipient, relayFee: BigInt(x.relayFee), data: x.data })).toBe(BigInt(x.context));
    }
    expect(v.vectors[0]!.context).not.toBe(v.vectors[2]!.context); // 1 wei fee change → different context
    expect(v.vectors.some((x) => x.data.length > 200)).toBe(true); // a shielded-swap action vector
  });

  it('any change of the action data changes the context', () => {
    const w = { processor: PROCESSOR, recipient: ADAPTER, feeRecipient: FEE_RECIPIENT, relayFee: 1n, data: '0x0102' as `0x${string}` };
    const base = computeContext(31337, POOL, SCOPE, w);
    expect(computeContext(31337, POOL, SCOPE, { ...w, data: '0x0103' })).not.toBe(base);
    expect(computeContext(31337, POOL, SCOPE, { ...w, data: '0x010200' })).not.toBe(base);
    expect(computeContext(31337, POOL, SCOPE, { ...w, data: '0x' })).not.toBe(base);
  });
});

describe('relay HTTP', () => {
  it('happy path: submits once, maturity header, 202', async () => {
    const t = await start();
    const r = await t.post(body());
    expect(r.status).toBe(202);
    expect(r.headers.get('x-omega-maturity')).toBe('local-prototype');
    const j = (await r.json()) as { status: string; txHash: string };
    expect(j.status).toBe('submitted');
    expect(t.calls.simulate).toBe(1);
    expect(t.calls.send).toBe(1);
  });

  it('circuit revision 1: a full withdrawal without change note (public signal 0 = 0) is relayed unchanged', async () => {
    const t = await start();
    const b = body();
    b.publicSignals[0] = '0';
    const r = await t.post(b);
    expect(r.status).toBe(202);
    expect(t.calls.simulate).toBe(1);
    expect(t.calls.send).toBe(1);
  });

  it('health and quote', async () => {
    const t = await start();
    const h = await fetch(`${t.base}/v1/health`);
    expect(h.headers.get('x-omega-maturity')).toBe('local-prototype');
    const q = (await (await fetch(`${t.base}/v1/quote?pool=${POOL}`)).json()) as { minFee: string; processor: string; feeRecipient: string; quoteId: string; expiresAt: string };
    expect(q.minFee).toBe('500');
    expect(q.processor).toBe(PROCESSOR);
    expect(q.feeRecipient).toBe(FEE_RECIPIENT);
    expect(Date.parse(q.expiresAt)).toBeGreaterThan(NOW);
    const r = await t.post({ ...body(), quoteId: q.quoteId });
    expect(r.status).toBe(202);
    expect(await err(await fetch(`${t.base}/v1/quote?pool=0x0000000000000000000000000000000000000001`))).toBe('pool_not_allowed');
  });

  it('quote shows the Omega relay margin from OmegaFeeConfig; the relay fee is network cost only', async () => {
    const FEE_CONFIG = '0x00000000000000000000000000000000000fee01';
    const seen: string[] = [];
    const t = await start({ feeBps: async (cfg, product) => (seen.push(`${cfg.toLowerCase()}:${product}`), 10) }, { feeConfig: FEE_CONFIG });
    const q = (await (await fetch(`${t.base}/v1/quote?pool=${POOL}`)).json()) as { relayFeeCovers: string; omegaFee: { bps: number | null; source: string; paidTo: string } };
    expect(q.relayFeeCovers).toBe('network_cost_only');
    expect(q.omegaFee).toMatchObject({ bps: 10, source: 'onchain' });
    expect(q.omegaFee.paidTo).toMatch(/FeeCollector/);
    expect(seen).toEqual([`${FEE_CONFIG}:${RELAY_MARGIN_PRODUCT}`]);
    // keccak256("RELAY_MARGIN") — same id as OmegaFeeConfig.RELAY_MARGIN
    expect(RELAY_MARGIN_PRODUCT).toBe('0x43d81a17e6913a430b5ef655c90342251813154e965a9f77326f103bb9804ed1'); // cast keccak RELAY_MARGIN
  });

  it('quote: fee config missing, unreadable or out of range → bps null, quote still served', async () => {
    const a = await start();
    expect(((await (await fetch(`${a.base}/v1/quote?pool=${POOL}`)).json()) as { omegaFee: { bps: null; source: string } }).omegaFee).toMatchObject({ bps: null, source: 'not_configured' });
    const b = await start({ feeBps: async () => { throw new Error('rpc down'); } }, { feeConfig: '0x00000000000000000000000000000000000fee01' });
    expect(((await (await fetch(`${b.base}/v1/quote?pool=${POOL}`)).json()) as { omegaFee: { bps: null; source: string } }).omegaFee).toMatchObject({ bps: null, source: 'unavailable' });
    const c = await start({ feeBps: async () => 500 }, { feeConfig: '0x00000000000000000000000000000000000fee01' });
    expect(((await (await fetch(`${c.base}/v1/quote?pool=${POOL}`)).json()) as { omegaFee: { bps: null; source: string } }).omegaFee).toMatchObject({ bps: null, source: 'unavailable' });
  });

  it('auth: missing, unknown, expired, wrong-scope token', async () => {
    const t = await start();
    let r = await t.post(body(), null);
    expect(r.status).toBe(401);
    expect(await err(r)).toBe('unauthenticated');
    r = await t.post(body(), 'not-a-known-token-xxxxxxxx');
    expect(r.status).toBe(401);
    r = await t.post(body(), EXPIRED_TOKEN);
    expect(r.status).toBe(401);
    expect(await err(r)).toBe('token_expired');
    r = await t.post(body(), OTHER_TOKEN); // scoped to OTHER_POOL only
    expect(r.status).toBe(403);
    expect(await err(r)).toBe('pool_not_allowed');
    expect(t.calls.send).toBe(0);
  });

  it('refuses Robinhood Chain mainnet/testnet and any non-anvil chain id', async () => {
    const t = await start();
    for (const chainId of [4663, 46630, 1]) {
      const r = await t.post(body({ chainId }));
      expect(r.status).toBe(400);
      expect(await err(r)).toBe('chain_refused');
    }
    expect(t.calls.send).toBe(0);
  });

  it('refuses when the RPC is not anvil 31337', async () => {
    let t = await start({ chainId: async () => 4663 });
    let r = await t.post(body());
    expect(r.status).toBe(503);
    expect(await err(r)).toBe('rpc_refused');
    server?.close();
    t = await start({ isAnvil: async () => false });
    r = await t.post(body());
    expect(await err(r)).toBe('rpc_refused');
    expect(t.calls.send).toBe(0);
  });

  it('pool allowlist', async () => {
    const t = await start();
    const r = await t.post(body({ pool: '0x0000000000000000000000000000000000000abc' }));
    expect(r.status).toBe(403);
    expect(await err(r)).toBe('pool_not_allowed');
  });

  it('tampered relayFee → context mismatch (fee not bound by proof)', async () => {
    const t = await start();
    const r = await t.post(body({ relayFee: 2000n, contextFee: 1000n }));
    expect(r.status).toBe(400);
    expect(await err(r)).toBe('fee_not_bound');
    expect(t.calls.send).toBe(0);
  });

  it('fee below quote, fee above value, processor and fee recipient mismatch', async () => {
    const t = await start();
    expect(await err(await t.post(body({ relayFee: 499n })))).toBe('fee_below_quote');
    expect(await err(await t.post(body({ relayFee: 2000n, value: 1999n })))).toBe('fee_exceeds_value');
    expect(await err(await t.post(body({ processor: RECIPIENT })))).toBe('processor_mismatch');
    expect(await err(await t.post(body({ feeRecipient: RECIPIENT })))).toBe('fee_recipient_mismatch');
    expect(t.calls.send).toBe(0);
  });

  it('replay: second job with the same nullifier is rejected; onchain-spent is rejected', async () => {
    const t = await start();
    expect((await t.post(body({ nullifier: 42n }))).status).toBe(202);
    const r = await t.post(body({ nullifier: 42n }));
    expect(r.status).toBe(409);
    expect(await err(r)).toBe('replay');
    t.spent.add(43n);
    const r2 = await t.post(body({ nullifier: 43n }));
    expect(r2.status).toBe(409);
    expect(await err(r2)).toBe('nullifier_spent');
    expect(t.calls.send).toBe(1);
  });

  it('idempotency key returns the original result without resubmitting', async () => {
    const t = await start();
    const a = await t.post(body({ nullifier: 7n }), TOKEN, { 'idempotency-key': 'job-key-0001' });
    expect(a.status).toBe(202);
    const b = await t.post(body({ nullifier: 7n }), TOKEN, { 'idempotency-key': 'job-key-0001' });
    expect(b.status).toBe(200);
    expect(((await b.json()) as { replayed: boolean }).replayed).toBe(true);
    expect(t.calls.send).toBe(1);
  });

  it('simulation revert → 422; submit failure releases the nullifier for retry', async () => {
    let t = await start({ simulate: async () => ({ ok: false, reason: 'InvalidProof' }) });
    let r = await t.post(body());
    expect(r.status).toBe(422);
    expect(await err(r)).toBe('simulation_failed');
    server?.close();
    let fail = true;
    t = await start({
      send: async () => {
        if (fail) throw new Error('boom');
        return `0x${'cd'.repeat(32)}`;
      },
    });
    r = await t.post(body({ nullifier: 5n }));
    expect(r.status).toBe(502);
    fail = false;
    expect((await t.post(body({ nullifier: 5n }))).status).toBe(202);
  });

  it('rate limits per token with 429 + retry-after', async () => {
    const t = await start({}, { tokenRate: 2 });
    expect((await t.post(body({ nullifier: 1n }))).status).toBe(202);
    expect((await t.post(body({ nullifier: 2n }))).status).toBe(202);
    const r = await t.post(body({ nullifier: 3n }));
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await err(r)).toBe('rate_limited');
  });

  it('rate limits per IP', async () => {
    const t = await start({}, { ipRate: 1 });
    expect((await fetch(`${t.base}/v1/health`)).status).toBe(200);
    expect((await fetch(`${t.base}/v1/health`)).status).toBe(429);
  });

  it('body limit → 413', async () => {
    const t = await start({}, { maxBody: 1024 });
    const big = { ...body(), pad: 'x'.repeat(5000) };
    const r = await t.post(big);
    expect(r.status).toBe(413);
  });

  it('validation errors: bad JSON, unknown fields, non-decimal signals, wrong signal count, overflow', async () => {
    const t = await start();
    expect(await err(await t.post('{not json'))).toBe('invalid_json');
    expect(await err(await t.post({ ...body(), extra: 1 }))).toBe('invalid_request');
    const b1 = body();
    b1.publicSignals[1] = '0x01';
    expect(await err(await t.post(b1))).toBe('invalid_request');
    const b2 = body();
    b2.publicSignals.pop();
    expect(await err(await t.post(b2))).toBe('invalid_request');
    const b3 = body();
    b3.publicSignals[0] = (1n << 256n).toString();
    expect(await err(await t.post(b3))).toBe('invalid_request');
    expect(await err(await t.post(body(), TOKEN, { 'idempotency-key': 'bad key!' }))).toBe('invalid_request');
    expect(t.calls.send).toBe(0);
  });

  it('never logs addresses, nullifiers, tokens or proofs', async () => {
    const t = await start();
    await t.post(body({ nullifier: 123456789012345n }));
    await t.post(body({ nullifier: 123456789012345n }));
    await t.post(body(), 'not-a-known-token-xxxxxxxx');
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toMatch(/0x[0-9a-fA-F]{6,}/);
    expect(all).not.toContain('123456789012345');
    expect(all).not.toContain(TOKEN);
    expect(redact(`Bearer abc 0x${'1'.repeat(40)} 1234567890123`)).toBe('bearer [redacted] 0x[redacted] [redacted-number]');
  });
});

describe('shielded actions', () => {
  const DATA = `0x${'ab'.repeat(64)}` as const;

  it('allowlisted adapter + action-scoped token: accepted and the data reaches the pool call', async () => {
    let sent = '';
    const t = await start({ send: async (tx) => ((sent = tx.data), `0x${'cd'.repeat(32)}`) });
    const r = await t.post(body({ recipient: ADAPTER, data: DATA }), ACTION_TOKEN);
    expect(r.status).toBe(202);
    expect(sent).toContain('ab'.repeat(64));
  });

  it('shielded actions need the higher action minimum fee (default 3× the pool minimum)', async () => {
    const t = await start();
    expect(await err(await t.post(body({ recipient: ADAPTER, data: DATA, relayFee: 1499n }), ACTION_TOKEN))).toBe('fee_below_quote');
    expect((await t.post(body({ nullifier: 41n, relayFee: 500n }), ACTION_TOKEN)).status).toBe(202); // plain: pool minimum
    const q = (await (await fetch(`${t.base}/v1/quote?pool=${POOL}`)).json()) as { minFee: string; actionMinFee: string; networkFee: unknown };
    expect([q.minFee, q.actionMinFee, q.networkFee]).toEqual(['500', '1500', null]);
    expect(t.calls.send).toBe(1);
  });

  it('plain token cannot submit actions', async () => {
    const t = await start();
    const r = await t.post(body({ recipient: ADAPTER, data: DATA }));
    expect(r.status).toBe(403);
    expect(await err(r)).toBe('scope_denied');
    expect(t.calls.send).toBe(0);
  });

  it('recipient that is not an allowlisted adapter is refused', async () => {
    const t = await start();
    const r = await t.post(body({ data: DATA }), ACTION_TOKEN);
    expect(r.status).toBe(403);
    expect(await err(r)).toBe('adapter_not_allowed');
  });

  it('data not bound by the proof context → fee_not_bound (relayer cannot edit the action)', async () => {
    const t = await start();
    const r = await t.post(body({ recipient: ADAPTER, data: DATA, contextData: '0x01' }), ACTION_TOKEN);
    expect(r.status).toBe(400);
    expect(await err(r)).toBe('fee_not_bound');
    expect(t.calls.send).toBe(0);
  });

  it('oversized or malformed data is rejected by the schema', async () => {
    const t = await start();
    const big = `0x${'00'.repeat(1025)}` as `0x${string}`;
    expect(await err(await t.post(body({ recipient: ADAPTER, data: big }), ACTION_TOKEN))).toBe('invalid_request');
    const odd = { ...body({ recipient: ADAPTER }), withdrawal: { ...body({ recipient: ADAPTER }).withdrawal, data: '0xabc' } };
    expect(await err(await t.post(odd, ACTION_TOKEN))).toBe('invalid_request');
  });

  it('a reverting action (e.g. minOut not met) is caught by simulation and never sent', async () => {
    const t = await start({ simulate: async () => ({ ok: false, reason: 'Too little received' }) });
    const r = await t.post(body({ recipient: ADAPTER, data: DATA }), ACTION_TOKEN);
    expect(r.status).toBe(422);
    expect(await err(r)).toBe('simulation_failed');
    expect(t.calls.send).toBe(0);
  });

  it('separate, stricter per-token rate limit for actions; plain withdrawals unaffected', async () => {
    const t = await start({}, { actionRate: 1 });
    expect((await t.post(body({ recipient: ADAPTER, data: DATA, nullifier: 1n }), ACTION_TOKEN)).status).toBe(202);
    const r = await t.post(body({ recipient: ADAPTER, data: DATA, nullifier: 2n }), ACTION_TOKEN);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
    expect((await t.post(body({ nullifier: 3n }), ACTION_TOKEN)).status).toBe(202);
  });
});

describe('sqlite replay store', () => {
  it('persists nullifier reservations across instances', () => {
    const p = `${process.env.TMPDIR ?? '/tmp'}/relay-${Date.now()}-${Math.random()}.sqlite`;
    const a = sqliteStore(p);
    expect(a.reserve({ jobId: 'j1', nullifierHash: '9', idempotencyKey: null, status: 'reserved', txHash: null, createdAt: 1 })).toBe(true);
    const b = sqliteStore(p);
    expect(b.reserve({ jobId: 'j2', nullifierHash: '9', idempotencyKey: null, status: 'reserved', txHash: null, createdAt: 2 })).toBe(false);
    b.update('j1', 'submitted', '0xabc');
    expect(a.getByNullifier('9')?.status).toBe('submitted');
    a.release('j1');
    expect(b.getByNullifier('9')).toBeUndefined();
  });
});
