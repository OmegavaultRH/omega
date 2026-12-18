/**
 * End-to-end on a LOCAL anvil only (chain 31337, anvil's public default test phrase; never a public network):
 * import the phrase → transfer job → review → confirm → jobs.signLocal → mined on anvil → job submitted with that
 * hash → receipt polling moves it on. Also a dApp eth_sendTransaction approved in the window and mined.
 * Skips when ~/.foundry/bin/anvil is missing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { keccak256 } from 'viem';
import { createReadClient, txFinality } from '@omega/chain';
import { contentSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';

const ANVIL = join(homedir(), '.foundry/bin/anvil');
const MNEMONIC = 'test test test test test test test test test test test junk';
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const RECIPIENT = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc'; // anvil account 5
const PASS = 'correct horse battery staple';
const RESERVED = new Set([3150, 3200, 3500, 3600, 3700, 4317, 8545]);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => (RESERVED.has(p) ? freePort().then(resolve, reject) : resolve(p)));
    });
    s.on('error', reject);
  });
}

async function rpc(url: string, method: string, params: unknown[] = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return ((await r.json()) as { result: any }).result;
}

const hasAnvil = existsSync(ANVIL);
let proc: ChildProcess | undefined;
let url = '';

describe.skipIf(!hasAnvil)('wallet on local anvil (31337)', () => {
  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    proc = spawn(ANVIL, ['--port', String(port), '--host', '127.0.0.1', '--chain-id', '31337', '--mnemonic', MNEMONIC, '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try {
        if ((await rpc(url, 'eth_chainId')) === '0x7a69') return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('anvil did not start');
  }, 20_000);

  afterAll(() => {
    proc?.kill('SIGTERM');
  });

  it('import → transfer job → review → jobs.signLocal → mined; job submitted with that hash; polling continues', async () => {
    const fx = makeEnv();
    const rc = createReadClient(31337, { rpcUrl: url, retryCount: 0 });
    const app = makeApp(fx, { wallet: { rpcUrls: { 31337: url }, pollWaitMs: 0 }, probe: (_c, h) => txFinality(rc, h) });
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    expect((await call(app, 'state.get')).walletChains).toContain(31337);
    const before = BigInt(await rpc(url, 'eth_getBalance', [RECIPIENT, 'latest']));
    const amount = 10n ** 18n;
    const { job, digest } = await call(app, 'jobs.create', {
      kind: 'transfer',
      idempotencyKey: 'idem_anvil_000000000001',
      material: { chainId: 31337, from: ACCT0, to: RECIPIENT, recipient: RECIPIENT, assetId: '31337:native', amountRaw: amount.toString(), valueRaw: amount.toString(), calldataHash: keccak256('0x') },
      tx: { to: RECIPIENT, data: '0x', value: amount.toString(), chainId: 31337 },
      summary: 'Send 1 ETH (anvil)',
    });
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
    const { txHash } = await call(app, 'jobs.signLocal', { jobId: job.id, maxFeeWei: '1000000000000000000' });
    const receipt = await rpc(url, 'eth_getTransactionReceipt', [txHash]);
    expect(receipt).toMatchObject({ status: '0x1', from: ACCT0.toLowerCase(), to: RECIPIENT.toLowerCase(), transactionHash: txHash });
    expect(BigInt(await rpc(url, 'eth_getBalance', [RECIPIENT, 'latest'])) - before).toBe(amount);
    let j = (await call(app, 'jobs.list')).find((x: { job: { id: string } }) => x.job.id === job.id).job;
    expect(j).toMatchObject({ state: 'submitted', txHash });
    await app.pollNow();
    j = (await call(app, 'jobs.list')).find((x: { job: { id: string } }) => x.job.id === job.id).job;
    expect(['confirming', 'finalized']).toContain(j.state);
  }, 30_000);

  it('dApp eth_sendTransaction on 31337: approved in the window, mined, result delivered to the right tab', async () => {
    const fx = makeEnv();
    const app = makeApp(fx, { wallet: { rpcUrls: { 31337: url }, pollWaitMs: 0 } });
    const SITE = 'https://app.example.org';
    fx.origins.add(`${SITE}/*`);
    await app.grants.grant(SITE);
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    const rpcCall = (method: string, params?: unknown[]) => app.handle(msg('dapp.rpc', { method, ...(params ? { params } : {}) }), contentSender(SITE), 'content') as Promise<any>;
    const c = await rpcCall('eth_requestAccounts');
    await call(app, 'walletRequest.decide', { id: c.data.pending, approve: true, account: ACCT0, maxFeeWei: '1000000000000000000' });
    expect((await rpcCall('wallet_switchEthereumChain', [{ chainId: '0x7a69' }])).data).toEqual({ result: null });
    expect((await rpcCall('eth_chainId')).data).toEqual({ result: '0x7a69' });
    const s = await rpcCall('eth_sendTransaction', [{ from: ACCT0, to: RECIPIENT, value: '0x2386f26fc10000' }]);
    const id = s.data.pending as string;
    const d = await call(app, 'walletRequest.decide', { id, approve: true, maxFeeWei: '1000000000000000000' });
    expect((await rpc(url, 'eth_getTransactionReceipt', [d.result])).status).toBe('0x1');
    const p = await app.handle(msg('dapp.poll', { requestId: id }), contentSender(SITE), 'content');
    expect(p).toMatchObject({ ok: true, data: { status: 'done', result: d.result } });
  }, 30_000);
});
