// Extension handoff on Base (8453), end to end on a LOCAL fork of Base.
// LOCAL ONLY:
//  * starts its own anvil on a free 127.0.0.1 port, forked from Base's public RPC (read only), chain 8453, with
//    --auto-impersonate so a SYNTHETIC user (no key) can send on the fork;
//  * the extension is the page-side mock (mocks.mjs mockExtensionScript): it answers handoff.get with a Base job and
//    records handoff.report;
//  * the mock wallet ('rpc' mode) forwards every request only to the fork; every Base read of the page is routed to it.
// Checks: the page test-runs the transaction from the reviewed sender, the wallet request carries an explicit gas limit
// below Base's 2^24 cap, the transfer is mined on the fork, the hash is reported with chain 8453; a transaction that
// would revert is shown in plain words and nothing can be signed. Nothing is sent to a real network.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, toHex } from 'viem';
import { freePort } from './deploy-admin.mjs';
import { RH_RPC, serve } from './multichain.mjs';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const BASE_RPC = 'https://mainnet.base.org';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const USER = '0x000000000000000000000000000000000000e2b7'; // synthetic, no key
const TO = '0x000000000000000000000000000000000000e2b8'; // synthetic recipient
const EXT = 'bljndhadbeejlcaohjggpojmhlkjcikf';
const GAS_CAP = 16_777_216n;

async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const balanceOf = async (url, who) => BigInt(await rpc(url, 'eth_call', [{ to: USDC, data: '0x70a08231' + who.slice(2).toLowerCase().padStart(64, '0') }, 'latest']));

async function startBaseFork(procs, log) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', BASE_RPC, ...forkBlockArgs(8453, BASE_RPC), '--chain-id', '8453', '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', '--silent'], { stdio: 'ignore' });
  procs.push(proc);
  for (let i = 0; i < 150; i++) {
    try {
      if ((await rpc(url, 'eth_chainId')) === '0x2105') break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (proc.exitCode !== null) throw new Error('Base fork anvil exited (is the public Base RPC reachable?)');
  }
  if (Number(await rpc(url, 'eth_chainId')) !== 8453) throw new Error('local fork is not chain 8453');
  if (!/^anvil/i.test(await rpc(url, 'web3_clientVersion'))) throw new Error('not an anvil node');
  log(`Base fork anvil pid ${proc.pid} on ${url}, block ${Number(await rpc(url, 'eth_blockNumber'))}`);
  return { url, proc };
}

const job = (jobId, amount) => ({
  jobId,
  token: 'b'.repeat(32),
  ext: EXT,
  from: USER,
  summary: `Send ${Number(amount) / 1e6} USDC on Base`,
  reviewedDigest: '0x' + '6b'.repeat(32),
  tx: { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [TO, amount] }), value: '0', chainId: 8453 },
});

export function handoffBaseForkTests({ ctx, connect, expect, BASE, SHOTS, noShots, procs }) {
  return {
    async handoff_base_fork(browser) {
      const log = (m) => console.log('handoff base fork:', m);
      const fork = await startBaseFork(procs, log);
      try {
        // Disposable funds for the synthetic user on the fork only: 0.1 ETH and 10 USDC (FiatToken balances: slot 9).
        await rpc(fork.url, 'anvil_setBalance', [USER, toHex(10n ** 17n)]);
        await rpc(fork.url, 'anvil_setStorageAt', [USDC, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 9n])), toHex(10_000_000n, { size: 32 })]);
        const routeBase = async (c) => {
          await c.exposeFunction('__e2eRpc', async (method, params) => {
            try {
              return { result: await rpc(fork.url, method, params) };
            } catch (e) {
              return { error: { code: -32603, message: e.message } };
            }
          });
          await serve(c, RH_RPC, 4663, { calls: [], sends: [], baseDown: false, balances: { 4663: {} } });
          await c.route(`${BASE_RPC}/**`, async (route) => {
            if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
            const body = route.request().postData() ?? '';
            if (/eth_sendRawTransaction|eth_sendTransaction/.test(body)) return route.abort();
            try {
              const r = await fetch(fork.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(120_000) });
              return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
            } catch {
              return route.abort().catch(() => undefined);
            }
          });
        };

        // 1. A USDC transfer on Base: test-run from the reviewed sender, explicit gas limit, signed once, reported on 8453.
        const ok = job('job_e2ebase0001', 2_500_000n);
        const a = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x2105', chainId: '0x2105', account: USER }, ext: ok, reducedMotion: true });
        try {
          await routeBase(a.c);
          await a.page.goto(`${BASE}/handoff#job=${ok.jobId}&t=${ok.token}&ext=${ok.ext}`);
          await a.page.getByText('What you are signing').waitFor();
          await connect(a.page);
          // Connecting moves the wallet to Robinhood Chain (the page's home network): the page asks to switch to Base.
          await a.page.getByRole('button', { name: 'Switch network' }).first().waitFor();
          expect(/Switch to Base/.test(await a.page.locator('main').innerText()), 'the page names Base as the network to switch to');
          expect((await a.page.getByTestId('tx-flow').count()) === 0, 'nothing to sign while the wallet is on another network');
          await a.page.getByRole('button', { name: 'Switch network' }).first().click();
          await a.page.getByTestId('tx-flow').waitFor({ timeout: 120_000 }).catch(async () => {
            const w = await a.page.evaluate(() => ({ calls: window.__walletCalls, switches: window.__chainSwitches, ext: window.__extMessages.map((m) => m.type) }));
            throw new Error(`no signing step: ${JSON.stringify(w)} ${(await a.page.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 600)}`);
          });
          const sheet = (await a.page.locator('main').innerText()).replace(/\s+/g, ' ');
          const gasRow = sheet.match(/Gas limit (\d+) \(estimate (\d+)/);
          expect(gasRow && BigInt(gasRow[1]) < GAS_CAP && BigInt(gasRow[1]) > BigInt(gasRow[2]), `gas limit row from the estimate, below 2^24 (${sheet.slice(sheet.indexOf('Gas limit'), sheet.indexOf('Gas limit') + 80)})`);
          const usdc0 = await balanceOf(fork.url, TO);
          await a.page.getByTestId('live-ack').check();
          await a.page.getByRole('button', { name: 'Authorize' }).click();
          await a.page.getByTestId('handoff-report').waitFor({ timeout: 60_000 });
          const sent = await a.page.evaluate(() => window.__sentTx);
          expect(sent.length === 1, `exactly one wallet request (${sent.length})`);
          const gas = BigInt(sent[0].gas ?? sent[0].gasLimit ?? 0);
          expect(gas > 0n && gas < GAS_CAP && gas === BigInt(gasRow[1]), `the wallet request carries the shown gas limit below 2^24 (${sent[0].gas})`);
          expect(sent[0].to.toLowerCase() === USDC && sent[0].data === ok.tx.data, 'the wallet signs exactly the reviewed payload');
          const msgs = await a.page.evaluate(() => window.__extMessages);
          const rep = msgs.find((m) => m.type === 'handoff.report');
          expect(rep && rep.payload.chainId === 8453 && /^0x[0-9a-f]{64}$/.test(rep.payload.txHash), `hash reported to the extension for chain 8453 (${JSON.stringify(rep?.payload)})`);
          const rcpt = await rpc(fork.url, 'eth_getTransactionReceipt', [rep.payload.txHash]);
          const tx = await rpc(fork.url, 'eth_getTransactionByHash', [rep.payload.txHash]);
          expect(rcpt?.status === '0x1', `mined on the fork (${rcpt?.status})`);
          expect(BigInt(tx.gas) === gas && Number(tx.chainId) === 8453, `the fork transaction has the gas limit and chain 8453 (${tx.gas}, ${tx.chainId})`);
          expect((await balanceOf(fork.url, TO)) - usdc0 === 2_500_000n, 'exactly 2.5 USDC reached the recipient');
          if (!noShots) await a.page.screenshot({ path: `${SHOTS}/handoff-base-signed-1440.png` });
          expect(a.errors.length === 0, `page errors: ${a.errors}`);
          log(`signed ${rep.payload.txHash}: gas limit ${gas}, used ${BigInt(rcpt.gasUsed)}`);
        } finally {
          await a.c.close();
        }

        // 2. A transfer the token would refuse (more than the balance): the test run fails, nothing can be signed.
        const bad = job('job_e2ebase0002', 1_000_000_000n);
        const b = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x2105', chainId: '0x2105', account: USER }, ext: bad, reducedMotion: true });
        try {
          await routeBase(b.c);
          await b.page.goto(`${BASE}/handoff#job=${bad.jobId}&t=${bad.token}&ext=${bad.ext}`);
          await b.page.getByText('What you are signing').waitFor();
          await connect(b.page);
          await b.page.getByTestId('handoff-gas-failed').waitFor({ timeout: 120_000 });
          const why = (await b.page.getByTestId('handoff-gas-failed').innerText()).replace(/\s+/g, ' ');
          expect(/would fail: .*Nothing can be signed/.test(why), `plain-words refusal (${why})`);
          expect((await b.page.getByTestId('tx-flow').count()) === 0 && (await b.page.getByRole('button', { name: 'Authorize' }).count()) === 0, 'no signing for a transaction that would revert');
          expect((await b.page.evaluate(() => window.__sentTx)).length === 0, 'no wallet request');
          if (!noShots) await b.page.screenshot({ path: `${SHOTS}/handoff-base-would-fail-1440.png` });
          log(`refused: ${why.slice(0, 200)}`);
        } finally {
          await b.c.close();
        }
      } finally {
        fork.proc.kill('SIGTERM');
      }
    },
  };
}
