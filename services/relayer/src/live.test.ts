/**
 * Live mode and public mode with an injected chain / RPC (no network). The real-RPC path is in anvil.live.test.ts.
 * Synthetic addresses only; the only keys are anvil's public dev keys.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { getAddress, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { computeContext } from './context.ts';
import { createRelayer, RelayError, sha256Hex, type RelayerConfig } from './relayer.ts';
import { createServer, parseCorsOrigins } from './server.ts';
import { createLogger, redact } from './log.ts';
import { memoryStore } from './store.ts';
import type { RelayerChain } from './chain.ts';
import { createWallet, loadSignerKey, WalletError, type WalletRpc } from './wallet.ts';

// anvil dev account #1 (public test key, never funded anywhere real)
const DEV_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const PROCESSOR = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const POOL = getAddress('0x00000000000000000000000000000000000a0011');
const ADAPTER = getAddress('0x00000000000000000000000000000000000a0021');
const OTHER = getAddress('0x00000000000000000000000000000000000a0099');
const RECIPIENT = getAddress('0x00000000000000000000000000000000000c0005');
const SCOPE = 777n;
const ASP_ROOT = 4242n;
const TOKEN = 'live-token-aaaaaaaaaaaaaaaa';
const NOW = 1_800_000_000_000;
const quiet = createLogger(() => undefined);

function body(o: { chainId?: number; nullifier?: bigint; recipient?: string; data?: Hex; aspRoot?: bigint; ctxChain?: number } = {}) {
  const w = { processor: PROCESSOR, recipient: (o.recipient ?? RECIPIENT) as `0x${string}`, feeRecipient: PROCESSOR, relayFee: 0n, data: o.data ?? ('0x' as Hex) };
  const ctx = computeContext(o.ctxChain ?? 4663, POOL, SCOPE, w);
  return {
    chainId: o.chainId ?? 4663,
    pool: POOL,
    withdrawal: { ...w, relayFee: '0' },
    proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
    publicSignals: ['1', (o.nullifier ?? 5n).toString(), '1000', '3', (o.aspRoot ?? ASP_ROOT).toString(), ctx.toString()],
  };
}

function liveFake(over: Partial<RelayerChain> = {}) {
  const calls = { send: 0, receipt: 0 };
  const chain: RelayerChain = {
    chainId: async () => 4663,
    isAnvil: async () => false,
    poolScope: async () => SCOPE,
    isSpent: async () => false,
    simulate: async () => ({ ok: true }),
    send: async () => (calls.send++, `0x${'ab'.repeat(32)}`),
    waitForReceipt: async () => (calls.receipt++, { status: 'success', gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 1n }),
    aspRoot: async () => ASP_ROOT,
    ...over,
  };
  return { chain, calls };
}

let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

async function start(chain: RelayerChain, cfg: Partial<RelayerConfig> = {}, srv: { publicRate?: number; cors?: string[] } = {}) {
  const store = memoryStore();
  const relayer = createRelayer(
    {
      poolAllowlist: [POOL],
      processor: PROCESSOR,
      feeRecipient: PROCESSOR,
      minFee: 0n,
      tokens: [{ hash: sha256Hex(TOKEN), pools: [POOL], action: 'withdraw', expiresAt: NOW / 1000 + 3600 }],
      actionAdapters: [ADAPTER],
      mode: 'live',
      chainId: 4663,
      now: () => NOW,
      ...cfg,
    },
    chain,
    store,
    quiet,
  );
  server = createServer(relayer, quiet, { publicJobRateLimitPerMin: srv.publicRate ?? 100, ipRateLimitPerMin: 1000, now: () => NOW, corsOrigins: srv.cors ?? [] });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (b: unknown, headers: Record<string, string> = {}) => fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
  return { base, post, store, relayer };
}
const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;

describe('live mode (one chain id, local signer)', () => {
  it('refuses a bad configuration', () => {
    const c = { poolAllowlist: [POOL], processor: PROCESSOR, feeRecipient: PROCESSOR, minFee: 0n, tokens: [] };
    expect(() => createRelayer({ ...c, mode: 'live' }, liveFake().chain, memoryStore(), quiet)).toThrow(/chain id/);
    expect(() => createRelayer({ ...c, mode: 'live', chainId: 31337 }, liveFake().chain, memoryStore(), quiet)).toThrow(/31337/);
  });

  it('accepts only the configured chain, waits for the receipt, labels responses live', async () => {
    const f = liveFake();
    const t = await start(f.chain);
    const q = (await (await fetch(`${t.base}/v1/quote?pool=${POOL}`)).json()) as { chainId: number; maturity: string; processor: string };
    expect(q).toMatchObject({ chainId: 4663, maturity: 'live', processor: PROCESSOR });
    for (const chainId of [31337, 46630, 1]) expect(await code(await t.post(body({ chainId }), { authorization: `Bearer ${TOKEN}` }))).toBe('chain_refused');
    const r = await t.post(body(), { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(202);
    expect(r.headers.get('x-omega-maturity')).toBe('live');
    const j = (await r.json()) as { jobId: string; status: string; receipt: string; txHash: string };
    expect(j).toMatchObject({ status: 'submitted', receipt: 'success' });
    expect(f.calls.receipt).toBe(1);
    const s = (await (await fetch(`${t.base}/v1/jobs/${j.jobId}`)).json()) as { status: string; txHash: string };
    expect(s).toEqual({ jobId: j.jobId, status: 'confirmed', txHash: j.txHash });
    expect(await code(await fetch(`${t.base}/v1/jobs/00000000-0000-0000-0000-000000000000`))).toBe('job_unknown');
    const h = (await (await fetch(`${t.base}/v1/health`)).json()) as Record<string, unknown>;
    expect(h).toMatchObject({ status: 'ok', mode: 'live', chainId: 4663, maturity: 'live' });
  });

  it('refuses when the RPC is not the configured chain', async () => {
    const t = await start(liveFake({ chainId: async () => 1 }).chain);
    expect(await code(await t.post(body(), { authorization: `Bearer ${TOKEN}` }))).toBe('rpc_refused');
  });

  it('stale ASP root → asp_root_stale before any send', async () => {
    const f = liveFake();
    const t = await start(f.chain);
    expect(await code(await t.post(body({ aspRoot: 1n }), { authorization: `Bearer ${TOKEN}` }))).toBe('asp_root_stale');
    expect(f.calls.send).toBe(0);
  });

  it('a reverted transaction releases the note for a retry (after the RT3-REL-02 cooldown, 0 here); a receipt timeout answers pending', async () => {
    let mode: 'revert' | 'timeout' | 'ok' = 'revert';
    const f = liveFake({
      waitForReceipt: async () => {
        if (mode === 'timeout') throw new WalletError('receipt_timeout', 'x');
        return { status: mode === 'revert' ? 'reverted' : 'success', gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 1n };
      },
    });
    const t = await start(f.chain, { revertCooldownMs: 0 });
    const r1 = await t.post(body(), { authorization: `Bearer ${TOKEN}` });
    expect(r1.status).toBe(502);
    expect(await code(r1)).toBe('tx_reverted');
    mode = 'timeout';
    const r2 = await t.post(body(), { authorization: `Bearer ${TOKEN}` }); // same nullifier is allowed again
    expect(r2.status).toBe(202);
    expect(((await r2.json()) as { receipt: string }).receipt).toBe('pending');
    mode = 'ok';
    expect(await code(await t.post(body(), { authorization: `Bearer ${TOKEN}` }))).toBe('replay'); // pending job still holds it
  });

  it('wallet refusals map to clear codes and release the note', async () => {
    for (const [c, status] of [['gas_price_too_high', 503], ['spend_cap_reached', 503], ['gas_limit_too_high', 422], ['send_failed', 502]] as const) {
      const f = liveFake({ send: async () => Promise.reject(new WalletError(c, 'x')) });
      const t = await start(f.chain);
      const r = await t.post(body(), { authorization: `Bearer ${TOKEN}` });
      expect(r.status).toBe(status);
      expect(await code(r)).toBe(c === 'send_failed' ? 'submit_failed' : c);
      expect(t.store.getByNullifier('5')).toBeUndefined();
      server!.closeAllConnections();
      await new Promise<void>((res) => server!.close(() => res()));
      server = undefined;
    }
  });

  it('balance gate: below the minimum the relay refuses new jobs with relay_balance_low', async () => {
    const f = liveFake();
    let empty = true;
    const t = await start(f.chain, { jobGate: () => (empty ? new RelayError(503, 'relay_balance_low', 'out of gas money', 300) : null) });
    const r = await t.post(body(), { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(503);
    expect(await code(r)).toBe('relay_balance_low');
    expect(f.calls.send).toBe(0);
    empty = false;
    expect((await t.post(body(), { authorization: `Bearer ${TOKEN}` })).status).toBe(202);
  });
});

describe('public mode (browser app, no token)', () => {
  it('off by default: a tokenless job is 401', async () => {
    const t = await start(liveFake().chain);
    expect(await code(await t.post(body()))).toBe('unauthenticated');
  });

  it('accepts tokenless jobs within the per-IP bucket; tokens keep working; bad tokens are still refused', async () => {
    const f = liveFake();
    const t = await start(f.chain, { publicJobs: true }, { publicRate: 2 });
    expect((await t.post(body({ nullifier: 1n }))).status).toBe(202);
    expect((await t.post(body({ nullifier: 2n }), { authorization: 'Bearer ' })).status).toBe(202);
    const r = await t.post(body({ nullifier: 3n }));
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
    // a token has its own bucket
    expect((await t.post(body({ nullifier: 4n }), { authorization: `Bearer ${TOKEN}` })).status).toBe(202);
    expect(await code(await t.post(body({ nullifier: 5n }), { authorization: 'Bearer not-a-known-token-xxxxxxxx' }))).toBe('unauthenticated');
  });

  it('shielded actions: allowlisted adapters only; pool allowlist still applies', async () => {
    const f = liveFake();
    const t = await start(f.chain, { publicJobs: true });
    expect((await t.post(body({ nullifier: 10n, recipient: ADAPTER, data: '0x1234' }))).status).toBe(202);
    expect(await code(await t.post(body({ nullifier: 11n, recipient: OTHER, data: '0x1234' })))).toBe('adapter_not_allowed');
    const b = { ...body({ nullifier: 12n }), pool: OTHER };
    expect(await code(await t.post(b))).toBe('pool_not_allowed');
  });

  it('public idempotency keys are scoped per client', async () => {
    const f = liveFake();
    const t = await start(f.chain, { publicJobs: true });
    const r1 = await t.post(body({ nullifier: 20n }), { 'idempotency-key': 'same-key-123' });
    expect(r1.status).toBe(202);
    const r2 = await t.post(body({ nullifier: 20n }), { 'idempotency-key': 'same-key-123' });
    expect(r2.status).toBe(200);
    expect(f.calls.send).toBe(1);
  });
});

describe('CORS in live mode', () => {
  it('exact https origins only in live mode', async () => {
    expect(parseCorsOrigins('https://app.omegavault.tech,https://*.evil.example,https://app.omegavault.tech/x,http://evil.example', true)).toEqual(['https://app.omegavault.tech']);
    expect(parseCorsOrigins('https://app.omegavault.tech')).toEqual([]);
    const t = await start(liveFake().chain, { publicJobs: true }, { cors: ['https://app.omegavault.tech'] });
    const p = await fetch(`${t.base}/v1/jobs`, { method: 'OPTIONS', headers: { origin: 'https://app.omegavault.tech' } });
    expect(p.status).toBe(204);
    expect(p.headers.get('access-control-allow-origin')).toBe('https://app.omegavault.tech');
    const o = await fetch(`${t.base}/v1/health`, { headers: { origin: 'https://other.example' } });
    expect(o.headers.get('access-control-allow-origin')).toBeNull();
  });
});

// ------------------------------------------------------------------ wallet (signing, nonces, caps) with a fake RPC
function fakeRpc(over: Partial<WalletRpc> = {}) {
  const sent: Hex[] = [];
  let count = 7;
  const rpc: WalletRpc = {
    getChainId: async () => 4663,
    getBalance: async () => 10n ** 18n,
    getTransactionCount: async () => count,
    estimateGas: async () => 1_000_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 40_000_000n, maxPriorityFeePerGas: 0n }),
    getBlock: async () => ({ baseFeePerGas: 20_000_000n }),
    sendRawTransaction: async ({ serializedTransaction }) => (sent.push(serializedTransaction), `0x${sent.length.toString(16).padStart(64, '0')}`),
    waitForTransactionReceipt: async () => ({ status: 'success', gasUsed: 900_000n, effectiveGasPrice: 20_000_000n, blockNumber: 1n }),
    ...over,
  };
  return { rpc, sent, setCount: (n: number) => void (count = n) };
}
const WOPTS = { chainId: 4663, maxGasPriceWei: 1_000_000_000n, maxSpendPerHourWei: 10n ** 16n, maxGasPerTx: 5_000_000n };

describe('wallet', () => {
  it('signs EIP-1559 for the configured chain, with sequential nonces under concurrency', async () => {
    const f = fakeRpc();
    const w = createWallet(f.rpc, DEV_KEY_1, WOPTS);
    expect(w.address).toBe(PROCESSOR);
    await Promise.all([1, 2, 3].map(() => w.sendTx({ to: POOL, data: '0x' })));
    const txs = f.sent.map((s) => parseTransaction(s));
    expect(txs.map((t) => t.nonce)).toEqual([7, 8, 9]);
    expect(txs.every((t) => t.chainId === 4663 && t.type === 'eip1559' && t.gas === 1_200_000n && t.maxFeePerGas === 40_000_000n)).toBe(true);
  });

  it('re-reads the nonce from the node after a send error', async () => {
    let fail = true;
    const f = fakeRpc();
    const send = f.rpc.sendRawTransaction;
    f.rpc.sendRawTransaction = async (a) => (fail ? Promise.reject(new Error('nonce too low')) : send(a));
    const w = createWallet(f.rpc, DEV_KEY_1, WOPTS);
    await expect(w.sendTx({ to: POOL, data: '0x' })).rejects.toMatchObject({ code: 'send_failed' });
    fail = false;
    f.setCount(12);
    await w.sendTx({ to: POOL, data: '0x' });
    expect(parseTransaction(f.sent[0]!).nonce).toBe(12);
  });

  it('gas price cap: refuses above the cap, clamps maxFeePerGas to it', async () => {
    const hi = fakeRpc({ getBlock: async () => ({ baseFeePerGas: 2_000_000_000n }) });
    await expect(createWallet(hi.rpc, DEV_KEY_1, WOPTS).sendTx({ to: POOL, data: '0x' })).rejects.toMatchObject({ code: 'gas_price_too_high' });
    const clamp = fakeRpc({ estimateFeesPerGas: async () => ({ maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 3_000_000_000n }) });
    await createWallet(clamp.rpc, DEV_KEY_1, WOPTS).sendTx({ to: POOL, data: '0x' });
    const t = parseTransaction(clamp.sent[0]!);
    expect(t.maxFeePerGas).toBe(1_000_000_000n);
    expect(t.maxPriorityFeePerGas).toBe(1_000_000_000n);
  });

  it('per-transaction gas cap and per-hour spend cap (actual cost replaces the reservation after the receipt)', async () => {
    const big = fakeRpc({ estimateGas: async () => 6_000_000n });
    await expect(createWallet(big.rpc, DEV_KEY_1, WOPTS).sendTx({ to: POOL, data: '0x' })).rejects.toMatchObject({ code: 'gas_limit_too_high' });
    let now = 0;
    const f = fakeRpc();
    // worst case per tx = 1.2M gas × 0.04 gwei = 4.8e13 wei; cap 1e14 → two fit, the third does not
    const w = createWallet(f.rpc, DEV_KEY_1, { ...WOPTS, maxSpendPerHourWei: 100_000_000_000_000n, now: () => now });
    const h1 = await w.sendTx({ to: POOL, data: '0x' });
    const h2 = await w.sendTx({ to: POOL, data: '0x' });
    await expect(w.sendTx({ to: POOL, data: '0x' })).rejects.toMatchObject({ code: 'spend_cap_reached' });
    await w.waitReceipt(h1); // actual 900k × 0.02 gwei = 1.8e13
    expect(w.spentLastHour()).toBe(18_000_000_000_000n + 48_000_000_000_000n);
    await w.waitReceipt(h2);
    await w.sendTx({ to: POOL, data: '0x' });
    now += 3_600_001;
    expect(w.spentLastHour()).toBe(0n);
  });
});

describe('signer key handling', () => {
  it('reads the key once, removes it from the env, never echoes it, and every logger masks it', () => {
    const env: Record<string, string | undefined> = { RELAYER_SIGNER_KEY: DEV_KEY_1 };
    const k = loadSignerKey(env, 'RELAYER_SIGNER_KEY');
    expect(privateKeyToAccount(k).address).toBe(PROCESSOR);
    expect(env.RELAYER_SIGNER_KEY).toBeUndefined();
    const lines: string[] = [];
    createLogger((l) => lines.push(l))('x', { a: DEV_KEY_1, b: DEV_KEY_1.slice(2).toUpperCase(), c: `key=${DEV_KEY_1.slice(2)}` });
    expect(lines.join('\n').toLowerCase()).not.toContain(DEV_KEY_1.slice(2));
    expect(redact(`oops ${DEV_KEY_1.slice(2)}`)).not.toContain(DEV_KEY_1.slice(2));
    const bad = { RELAYER_SIGNER_KEY: 'not-a-key-but-a-secret-value' };
    expect(() => loadSignerKey(bad, 'RELAYER_SIGNER_KEY')).toThrow(/^RELAYER_SIGNER_KEY is not a 32-byte hex private key$/);
    expect(() => loadSignerKey({}, 'RELAYER_SIGNER_KEY')).toThrow(/missing/);
  });
});
