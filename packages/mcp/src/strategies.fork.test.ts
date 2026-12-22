/**
 * Strategies and a paid request end to end against REAL Base state on a local anvil fork:
 *
 *   OMEGA_FORK=1 pnpm vitest run packages/mcp/src/strategies.fork.test.ts
 *
 * Starts its own anvil (port OMEGA_FORK_BASE_PORT, default 8747) forked from the public Base RPC (read-only upstream)
 * and stops only that process. The agent wallet is created through the REAL Omega agent wallet factory on Base
 * (0x9B45…779f) by anvil's public dev account 0 (unlocked on the fork; never a real key). The agent key is made by the
 * MCP signer in a temporary keystore. Two DCA runs (ETH -> USDC) go through the LIVE Omega swap router on Base; then a
 * local HTTP server answers 402 with x402 requirements, the agent wallet pays it in USDC, and the server checks the
 * Transfer on the fork before answering. Nothing reaches the real network.
 *
 * Quotes are read from the upstream RPC (a route scan makes many calls); everything else runs on the fork.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWalletClient, decodeEventLog, erc20Abi, getAddress, http as viemHttp, type Address, type Hex } from 'viem';
import { createReadClient } from '@omega/chain';
import { createAgentTools } from './agentTools.ts';
import { createStrategyTools } from './strategyTools.ts';
import type { HttpFetch } from './x402.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FORK = process.env.OMEGA_FORK === '1';
const PORT = Number(process.env.OMEGA_FORK_BASE_PORT ?? 8747);
const RPC = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.OMEGA_FORK_BASE_RPC ?? 'https://mainnet.base.org';
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const PAYEE = getAddress('0x00000000000000000000000000000000000Fee02');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const FACTORY = '0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f';
const log = (...a: unknown[]) => console.log('[base fork]', ...a);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

describe.skipIf(!FORK)('strategies + paid request through an agent wallet on an anvil fork of Base', () => {
  let anvil: ChildProcess | undefined;
  let server: http.Server | undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-strat-fork-'));
  const fork = createReadClient(8453, { rpcUrl: RPC, timeoutMs: 60_000 });
  const upstream = createReadClient(8453, { rpcUrl: UPSTREAM, timeoutMs: 30_000 });
  const owner = createWalletClient({ account: DEV, transport: viemHttp(RPC) });
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'fork test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore') };

  beforeAll(async () => {
    if (process.env.OMEGA_FORK_EXISTING !== '1') anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', UPSTREAM, ...forkBlockArgs(8453, UPSTREAM), '--port', String(PORT), '--host', '127.0.0.1', '--no-rate-limit', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await rpc('eth_chainId')) === '0x2105') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(await fork.client.getCode({ address: FACTORY })).not.toBe('0x');
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (anvil?.pid) process.kill(anvil.pid, 'SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });

  it('owner creates a wallet via the real factory -> 2 DCA runs via the live Omega router -> a 402 paid in USDC', async () => {
    const agentTools = createAgentTools({ clientFor: () => fork.client, env, kdf: { n: 1024, r: 8, p: 1 } });
    const key = agentTools.agentKeyCreate() as { address: Address };
    const built = (await agentTools.agentWalletBuild({ action: 'create', chainId: 8453, owner: DEV, caps: [{ asset: 'ETH', perTx: '0.002', perPeriod: '0.01', periodHours: 24 }, { asset: USDC, perTx: '1', perPeriod: '5', periodHours: 24 }], recipients: [DEV, PAYEE], fundEth: '0.02', salt: 'strategies-fork' })) as { ok: boolean; wallet: Address; transactions: { to: string; data: string; value: string }[] };
    expect(built.ok).toBe(true);
    let createGas = 0n;
    for (const t of built.transactions) {
      const hash = await owner.sendTransaction({ account: DEV, chain: null, to: t.to as Address, data: t.data as Hex, value: BigInt(t.value) });
      const r = await fork.client.waitForTransactionReceipt({ hash });
      expect(r.status).toBe('success');
      if (t.to.toLowerCase() === FACTORY.toLowerCase()) createGas = r.gasUsed;
    }
    const wallet = built.wallet;
    log('wallet', wallet, 'created through the real factory, gas', createGas);
    await rpc('anvil_setBalance', [key.address, '0x2386f26fc10000']); // 0.01 ETH for gas

    // the scheduler clock moves with the fork's clock
    let offset = 0;
    const now = () => Date.now() + offset;
    const tick = async () => {
      offset += 61_000;
      await rpc('evm_increaseTime', [61]);
      await rpc('evm_mine');
    };

    // a local x402 server: 402 first, then checks the USDC Transfer on the fork
    const AMOUNT = 10_000n; // 0.01 USDC
    let verified: Hex | null = null;
    server = http.createServer(async (req, res) => {
      const h = req.headers['x-payment'];
      if (!h) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: AMOUNT.toString(), asset: USDC, payTo: PAYEE, resource: 'https://paid.example.org/quote', description: 'one quote', mimeType: 'application/json', maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } }] }));
        return;
      }
      const proof = JSON.parse(Buffer.from(String(h), 'base64').toString()) as { payload: { transaction: Hex } };
      const r = await fork.client.getTransactionReceipt({ hash: proof.payload.transaction });
      const paid = r.status === 'success' && r.logs.some((l) => {
        if (l.address.toLowerCase() !== USDC.toLowerCase()) return false;
        try {
          const e = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
          return e.eventName === 'Transfer' && getAddress(e.args.from) === wallet && getAddress(e.args.to) === PAYEE && e.args.value === AMOUNT;
        } catch {
          return false;
        }
      });
      if (!paid) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end('{"x402Version":1,"error":"payment not found","accepts":[]}');
        return;
      }
      verified = proof.payload.transaction;
      res.writeHead(200, { 'content-type': 'application/json', 'x-payment-response': Buffer.from(JSON.stringify({ success: true, transaction: verified, network: 'base', payer: wallet })).toString('base64') });
      res.end('{"price":"42"}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    // test only: the https URL is served by the local server (the real fetch refuses loopback addresses)
    const localFetch: HttpFetch = (r) =>
      new Promise((resolve, reject) => {
        const u = new URL(r.url);
        const q = http.request({ host: '127.0.0.1', port, path: u.pathname + u.search, method: r.method, headers: r.headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), body: Buffer.concat(chunks), truncated: false }));
        });
        q.on('error', reject);
        q.end();
      });

    const tools = createStrategyTools({ env, readClientFor: () => fork, quoteClientFor: () => upstream, now, fetch: localFetch, receiptTimeoutMs: 60_000, file: path.join(dir, 'strategies.json') });
    const c = (await tools.strategyCreate({ kind: 'dca', chainId: 8453, wallet, sell: 'ETH', buy: 'USDC', amountPerRun: '0.001', everyMinutes: 1, maxRuns: 2, slippageBps: 100 })) as { ok: boolean; strategy: { id: string }; reason?: string };
    expect(c.ok, c.reason).toBe(true);
    const usdcOf = (a: Address) => fork.client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

    // The public upstream RPC sometimes fails a route scan ("No route" under rate limits): the scheduler backs off and
    // retries; here the retry time is skipped to instead of waited for.
    const runUntil = async (runs: number) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        await tools.strategyScheduler.runOnce();
        const x = tools.strategyScheduler.store.strategy(c.strategy.id)!;
        if (x.runs >= runs) return x;
        log('retrying after:', x.lastCheck?.note);
        await new Promise((r) => setTimeout(r, 3_000));
        if (x.nextRunAt > now()) offset += x.nextRunAt - now() + 1_000;
      }
      return tools.strategyScheduler.store.strategy(c.strategy.id)!;
    };
    let s = await runUntil(1);
    log('run 1', s.history.at(-1));
    expect(s.history.at(-1)!.result).toBe('success');
    const after1 = await usdcOf(wallet);
    expect(after1).toBeGreaterThan(0n);

    await tools.strategyScheduler.runOnce(); // not due yet: nothing happens
    expect(tools.strategyScheduler.store.strategy(c.strategy.id)!.runs).toBe(1);

    await tick();
    s = await runUntil(2);
    log('run 2', s.history.at(-1));
    expect(s.runs).toBe(2);
    expect(s.status).toBe('done');
    const after2 = await usdcOf(wallet);
    expect(after2).toBeGreaterThan(after1);
    for (const h of s.history) expect(BigInt(h.gasUsed!)).toBeLessThan(2n ** 24n);
    log('USDC bought', after2, 'ETH left', await fork.client.getBalance({ address: wallet }));

    // the paid request: over maxAmount first (nothing paid), then within it
    const refused = (await tools.payRequest({ url: 'https://paid.example.org/quote', agentWallet: wallet, maxAmount: '0.001' })) as { ok: boolean; refused: string };
    expect(refused).toMatchObject({ ok: false, refused: 'over maxAmount' });
    expect(await usdcOf(PAYEE)).toBe(0n);
    const paid = (await tools.payRequest({ url: 'https://paid.example.org/quote', agentWallet: wallet, maxAmount: '0.05' })) as { ok: boolean; status: number; body: string; paid: { transaction: Hex }; settlement: { success: boolean } };
    log('paid request', paid.status, paid.body, paid.paid);
    expect(paid).toMatchObject({ ok: true, status: 200, body: '{"price":"42"}', settlement: { success: true } });
    expect(verified).toBe(paid.paid.transaction);
    expect(await usdcOf(PAYEE)).toBe(AMOUNT);
    const pr = await fork.client.getTransactionReceipt({ hash: paid.paid.transaction });
    log('payment gas', pr.gasUsed);
    expect(await usdcOf(wallet)).toBe(after2 - AMOUNT);
  }, 300_000);
});
