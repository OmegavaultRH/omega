// Agent wallets (/agents), end to end on a LOCAL fork against the REAL deployed OmegaAgentWalletFactory
// (docs/agents/agent-wallets.md). LOCAL ONLY:
//  * starts its own anvil on a free 127.0.0.1 port, forked read-only from Base's public RPC (chain 8453) and, when
//    OMEGA_FORK_UPSTREAM is set, a second one from that Robinhood Chain RPC (chain 4663; skipped otherwise, the URL is
//    never printed), with --auto-impersonate so a SYNTHETIC owner can send (no key exists); the anvils stop at the end;
//  * the app is built with the real deployments files (`vite build --mode forkdeployed`), so the page uses the deployed
//    factory of each chain;
//  * in the browser, as the owner: Agents → network → Create agent wallet (caps, expiry, recipients, preview in plain
//    words, createWallet signed in the mock wallet), then deposit ETH (and USDC on Base), set a cap, pause, withdraw
//    while paused, unpause and remove the agent. Each step is checked on chain.
// Every transaction carries an explicit gas limit below 2^24 and uses less; the gas of each is reported. Nothing is sent
// to a real network.
import { spawn, execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { freePort } from './deploy-admin.mjs';

const WEB = fileURLToPath(new URL('../', import.meta.url));
const DEPLOYMENTS = { 8453: fileURLToPath(new URL('../../../packages/chain/src/deployments.8453.ts', import.meta.url)), 4663: fileURLToPath(new URL('../../../packages/chain/src/deployments.4663.ts', import.meta.url)) };
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const PUBLIC_RPC = { 8453: 'https://mainnet.base.org', 4663: 'https://rpc.mainnet.chain.robinhood.com' };
const OWNER = '0x000000000000000000000000000000000000a9e1'; // synthetic owner, no key
const AGENT = '0x000000000000000000000000000000000000a9e2'; // synthetic agent key address
const AGENT2 = '0x000000000000000000000000000000000000a9e3';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ETH = 10n ** 18n;
const CAP = 16_777_216n;
const WALLET_ABI = parseAbi([
  'function paused() view returns (bool)',
  'function cap(address asset) view returns (uint128 perTx, uint128 perPeriod, uint32 period, uint64 windowStart, uint128 spent)',
  'function agents() view returns (address[] a, uint64[] validUntil)',
  'function owner() view returns (address)',
  'function recipients() view returns (address[])',
]);
const FACTORY_ABI = parseAbi(['function isWallet(address) view returns (bool)']);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const call = async (url, to, abi, functionName, args = []) => {
  const { decodeFunctionResult } = await import('viem');
  const data = encodeFunctionData({ abi, functionName, args });
  return decodeFunctionResult({ abi, functionName, data: await rpc(url, 'eth_call', [{ to, data }, 'latest']) });
};
const ethOf = async (url, who) => BigInt(await rpc(url, 'eth_getBalance', [who, 'latest']));
const waitFor = async (fn, ms, what) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${what}`);
};

async function startFork(procs, chainId, upstream, log) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', upstream, '--chain-id', String(chainId), '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', '--silent'], { stdio: 'ignore' });
  procs.push(proc);
  for (let i = 0; i < 150; i++) {
    try {
      if (Number(await rpc(url, 'eth_chainId')) === chainId) break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (proc.exitCode !== null) throw new Error(`fork anvil for ${chainId} exited (is the upstream RPC reachable?)`);
  }
  if (Number(await rpc(url, 'eth_chainId')) !== chainId) throw new Error(`local fork is not chain ${chainId}`);
  if (!/^anvil/i.test(await rpc(url, 'web3_clientVersion'))) throw new Error('not an anvil node');
  log(`chain ${chainId} fork anvil pid ${proc.pid} on ${url}, block ${Number(await rpc(url, 'eth_blockNumber'))}`);
  return { url, proc };
}

async function minedFrom(url, from, after) {
  const head = Number(await rpc(url, 'eth_blockNumber'));
  const out = [];
  for (let b = after + 1; b <= head; b++) {
    const blk = await rpc(url, 'eth_getBlockByNumber', [toHex(b), true]);
    for (const tx of blk?.transactions ?? []) if (tx.from.toLowerCase() === from.toLowerCase()) out.push({ tx, receipt: await rpc(url, 'eth_getTransactionReceipt', [tx.hash]) });
  }
  return out;
}

export function agentsForkTests({ ctx, expect, SHOTS, noShots, procs, tmp, port, results }) {
  /** One full owner journey on `chainId` against the real factory on a local fork. */
  async function journey(browser, chainId, upstream, web) {
    const log = (m) => console.log(`agents fork ${chainId}:`, m);
    const mod = await import(`../../../packages/chain/src/deployments.${chainId}.ts`);
    const factory = mod[`DEPLOYMENTS_${chainId}`].contracts.agentWalletFactory.toLowerCase();
    const fork = await startFork(procs, chainId, upstream, log);
    const url = fork.url;
    const gas = [];
    try {
      expect((await rpc(url, 'eth_getCode', [factory, 'latest'])).length > 2, `real agent wallet factory ${factory} has code on the ${chainId} fork`);
      await rpc(url, 'anvil_setBalance', [OWNER, toHex(5n * ETH)]);
      if (chainId === 8453) await rpc(url, 'anvil_setStorageAt', [USDC, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [OWNER, 9n])), toHex(100_000_000n, { size: 32 })]);

      const o = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: toHex(chainId), chainId: toHex(chainId), account: OWNER }, reducedMotion: true, ...(chainId === 4663 ? { forkRpc: url } : {}) });
      const { c, page, errors } = o;
      try {
        await c.exposeFunction('__e2eRpc', async (method, params) => {
          try {
            return { result: await rpc(url, method, params) };
          } catch (e) {
            return { error: { code: -32603, message: e.message } };
          }
        });
        // The chain under test reads from the LOCAL fork; the other network's RPC is cut off (reads fail, nothing sent).
        const other = chainId === 8453 ? PUBLIC_RPC[4663] : PUBLIC_RPC[8453];
        await c.route(`${other}/**`, (route) => route.abort());
        if (chainId === 8453) {
          await c.route(`${PUBLIC_RPC[8453]}/**`, async (route) => {
            if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
            const body = route.request().postData() ?? '';
            if (/eth_sendRawTransaction|eth_sendTransaction/.test(body)) return route.abort();
            try {
              const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(120_000) });
              return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
            } catch {
              return route.abort().catch(() => undefined);
            }
          });
        }
        const fail = async (what, e) => {
          if (!noShots) await page.screenshot({ path: `${SHOTS}/agents-${chainId}-fail.png`, fullPage: true }).catch(() => undefined);
          throw new Error(`${what}: ${e.message.split('\n')[0]} · page: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-900)}`);
        };
        const head = async () => Number(await rpc(url, 'eth_blockNumber'));
        /** Click the action, check the preview, sign; wait for the wallet request and the mined transaction. */
        const step = async (label, click, to, scope = page, waitConfirmed = true) => {
          const n = (await page.evaluate(() => window.__sentTx.length)) + 1;
          const b0 = await head();
          await click();
          const preview = scope.getByTestId('agent-preview');
          await preview.waitFor({ timeout: 60_000 }).catch((e) => fail(`${label}: preview`, e));
          const words = (await preview.innerText()).replace(/\s+/g, ' ');
          await scope.getByTestId('agent-sign').click();
          await waitFor(async () => (await page.evaluate(() => window.__sentTx.length)) >= n, 120_000, `${label} sent`).catch((e) => fail(label, e));
          const req = (await page.evaluate(() => window.__sentTx))[n - 1];
          expect(req.to.toLowerCase() === to.toLowerCase(), `${label}: to ${to} (${req.to})`);
          expect(req.gas !== undefined && BigInt(req.gas) < CAP, `${label}: explicit gas limit below 2^24 (${req.gas})`);
          const m = await waitFor(async () => (await minedFrom(url, OWNER, b0)).find((x) => x.tx.to?.toLowerCase() === to.toLowerCase() && x.tx.input === (req.data ?? '0x')), 60_000, `${label} mined`);
          expect(m.receipt.status === '0x1', `${label}: succeeded on the fork`);
          const used = BigInt(m.receipt.gasUsed);
          expect(used < CAP, `${label}: gasUsed ${used} below 2^24`);
          gas.push(`${label} ${used}`);
          log(`${label}: gasUsed ${used} (limit ${BigInt(req.gas)}) · preview: ${words.slice(0, 160)}`);
          if (waitConfirmed) await scope.locator('[data-testid="agent-sending"][data-state="confirming"], [data-testid="agent-sending"][data-state="finalized"]').first().waitFor({ timeout: 60_000 }).catch((e) => fail(`${label} confirmed in the page`, e));
          return { req, used, words };
        };

        // 1. The page, connected, on the network under test.
        await page.goto(`${web}/agents`);
        await page.getByRole('button', { name: 'Connect wallet' }).first().click();
        await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
        await page.getByLabel('Connected wallet').waitFor();
        await page.getByRole('group', { name: 'Network for agent wallets' }).getByRole('button', { name: chainId === 8453 ? 'Base' : 'Robinhood Chain' }).click();
        await page.locator(`[data-agent-factory="${factory}"]`).waitFor({ state: 'attached', timeout: 30_000 }).catch((e) => fail('agents page', e));
        await page.getByTestId('agent-create-open').click();

        // 2. Create: agent, ETH cap 0.01 / 0.05 per day (and USDC 10 / 50 on Base), 30 days, the owner as recipient.
        await page.getByTestId('agent-address').fill(AGENT);
        await page.getByTestId('cap-ETH-tx').fill('0.01');
        await page.getByTestId('cap-ETH-period').fill('0.05');
        if (chainId === 8453) {
          await page.getByTestId('cap-USDC-tx').fill('10');
          await page.getByTestId('cap-USDC-period').fill('50');
        }
        await page.getByTestId('agent-preview-open').click();
        const plan = page.getByTestId('agent-plan');
        await plan.waitFor({ timeout: 60_000 }).catch((e) => fail('plan', e));
        const planText = (await plan.innerText()).replace(/\s+/g, ' ');
        expect(/ETH: at most 0\.01 in one transaction and 0\.05 every day/.test(planText), `plain-words plan: ${planText.slice(0, 300)}`);
        const wallet = await plan.getAttribute('data-predicted');
        expect(/^0x[0-9a-f]{40}$/.test(wallet), `predicted wallet ${wallet}`);
        expect((await rpc(url, 'eth_getCode', [wallet, 'latest'])) === '0x', 'no wallet before createWallet');
        if (!noShots) await page.screenshot({ path: `${SHOTS}/agents-${chainId}-plan.png`, fullPage: true });
        const created = await step('createWallet', () => page.getByTestId('agent-create-submit').click(), factory, plan, false);
        expect((await rpc(url, 'eth_getCode', [wallet, 'latest'])).length > 2, `wallet deployed at the predicted address ${wallet}`);
        expect((await call(url, factory, FACTORY_ABI, 'isWallet', [wallet])) === true, 'the real factory registers it');
        expect((await call(url, wallet, WALLET_ABI, 'owner')).toLowerCase() === OWNER, 'owned by the connected wallet');
        const [agents, until] = await call(url, wallet, WALLET_ABI, 'agents');
        expect(agents.length === 1 && agents[0].toLowerCase() === AGENT, `agent set (${agents})`);
        const blk = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
        const days = Number(until[0] - BigInt(blk.timestamp)) / 86400;
        expect(days > 29.9 && days <= 30.01, `agent expiry about 30 days (${days.toFixed(3)})`);
        await page.getByTestId('agent-created').waitFor({ timeout: 60_000 }).catch((e) => fail('created view', e));
        const cfg = await page.getByTestId('agent-mcp-config').innerText();
        expect(cfg.includes('@omegavaultrh/mcp') && cfg.includes('"OMEGA_AGENT_SIGNER": "1"'), 'MCP snippet with the signer on');
        expect((await page.getByTestId('agent-mcp-instruction').innerText()).toLowerCase().includes(wallet), 'the agent is told its wallet');
        await page.getByTestId('agent-created').getByRole('button', { name: 'Close', exact: true }).click();

        // 3. The wallet in the list (factory events where the RPC allows, else remembered by this browser).
        const card = page.locator(`[data-testid="agent-wallet"][data-wallet="${wallet}"]`);
        await card.locator('[data-testid="agent-caps"]').waitFor({ timeout: 60_000 }).catch((e) => fail('wallet card', e));

        // 4. Deposit 0.5 ETH (a plain send to the wallet), and 50 USDC on Base (transfer to the wallet).
        await card.getByTestId('agent-deposit-amount').fill('0.5');
        const dEth = await step('deposit 0.5 ETH', () => card.getByTestId('agent-deposit').click(), wallet, card);
        expect(BigInt(dEth.req.value) === ETH / 2n && (await ethOf(url, wallet)) === ETH / 2n, 'wallet holds 0.5 ETH');
        if (chainId === 8453) {
          await card.getByRole('group', { name: 'Asset to deposit' }).getByRole('button', { name: 'USDC' }).click();
          await card.getByTestId('agent-deposit-amount').fill('50');
          await step('deposit 50 USDC', () => card.getByTestId('agent-deposit').click(), USDC, card);
          expect((await call(url, USDC, ERC20, 'balanceOf', [wallet])) === 50_000_000n, 'wallet holds 50 USDC');
        }
        await card.locator('tr[data-asset="ETH"][data-balance="500000000000000000"]').waitFor({ timeout: 60_000 }).catch((e) => fail('balance shown', e));

        // 5. Change a cap: Robinhood Chain USDG (a new token cap), Base USDC 5 / 20 per week.
        const capToken = chainId === 8453 ? { sym: 'USDC', addr: USDC } : { sym: 'USDG', addr: USDG };
        await card.getByRole('tab', { name: 'Limits' }).click();
        await card.getByRole('group', { name: 'Asset', exact: true }).getByRole('button', { name: capToken.sym }).click();
        await card.getByRole('group', { name: 'Limit period' }).getByRole('button', { name: 'Week' }).click();
        await card.getByTestId('agent-cap-tx').fill('5');
        await card.getByTestId('agent-cap-period').fill('20');
        await step(`setCap ${capToken.sym}`, () => card.getByTestId('agent-cap-save').click(), wallet, card);
        const cap = await call(url, wallet, WALLET_ABI, 'cap', [capToken.addr]);
        expect(cap[0] === 5_000_000n && cap[1] === 20_000_000n && cap[2] === 7 * 86400, `cap on chain (${cap.slice(0, 3)})`);
        await card.locator(`tr[data-asset="${capToken.sym}"][data-per-tx="5000000"]`).waitFor({ timeout: 60_000 }).catch((e) => fail('cap shown', e));

        // 6. Pause.
        await step('pause', () => card.getByTestId('agent-pause').click(), wallet, card);
        expect((await call(url, wallet, WALLET_ABI, 'paused')) === true, 'paused on chain');
        await page.locator(`[data-testid="agent-wallet"][data-wallet="${wallet}"][data-state="paused"]`).waitFor({ timeout: 60_000 }).catch((e) => fail('paused shown', e));

        // 7. Withdraw 0.2 ETH to the owner while paused.
        await card.getByRole('tab', { name: 'Withdraw' }).click();
        await card.getByRole('group', { name: 'Asset to withdraw' }).getByRole('button', { name: 'ETH' }).click();
        await card.getByTestId('agent-withdraw-amount').fill('0.2');
        const owner0 = await ethOf(url, OWNER);
        const w = await step('withdraw 0.2 ETH', () => card.getByTestId('agent-withdraw').click(), wallet, card);
        expect((await ethOf(url, wallet)) === (3n * ETH) / 10n, 'wallet holds 0.3 ETH after the withdrawal');
        expect((await ethOf(url, OWNER)) > owner0, 'the owner got the ETH back (minus gas)');
        expect(/Withdraw 0\.2 ETH to/.test(w.words), `withdraw preview in plain words (${w.words.slice(0, 120)})`);

        // 8. Unpause, add a second agent, remove the first.
        await step('unpause', () => card.getByTestId('agent-unpause').click(), wallet, card);
        expect((await call(url, wallet, WALLET_ABI, 'paused')) === false, 'unpaused on chain');
        await card.getByRole('tab', { name: 'Agents' }).click();
        await card.getByTestId('agent-add-agent').fill(AGENT2);
        await step('setAgent (add)', () => card.getByTestId('agent-add-agent-submit').click(), wallet, card);
        await card.locator(`li[data-agent="${AGENT2}"]`).waitFor({ timeout: 60_000 }).catch((e) => fail('second agent shown', e));
        await step('revokeAgent', () => card.locator(`li[data-agent="${AGENT}"]`).getByTestId('agent-revoke').click(), wallet, card);
        const [after] = await call(url, wallet, WALLET_ABI, 'agents');
        expect(after.length === 1 && after[0].toLowerCase() === AGENT2, `agents now ${after}`);

        if (!noShots) await page.screenshot({ path: `${SHOTS}/agents-${chainId}-done.png`, fullPage: true });
        expect(errors.length === 0, `page errors: ${errors}`);
        const note = `fork of ${chainId}, real factory ${factory}: wallet ${wallet} created (createWallet ${created.used} gas), deposit, cap, pause, withdraw while paused, unpause, add and remove an agent; gas: ${gas.join(', ')}`;
        log(note);
        results?.push({ name: `agents_fork_${chainId}:detail`, ok: true, note });
      } finally {
        await c.close();
      }
    } finally {
      fork.proc.kill('SIGTERM');
    }
  }

  let built = null;
  async function build() {
    if (built) return built;
    const dist = `${tmp}/agents-dist-${port}`;
    execSync(`npx vite build --mode forkdeployed --outDir ${dist} --emptyOutDir`, { cwd: WEB, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_8453: DEPLOYMENTS[8453], OMEGA_E2E_DEPLOYMENTS_4663: DEPLOYMENTS[4663] } });
    const preview = spawn('npx', ['vite', 'preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1', '--outDir', dist, '--bypass-lock'], { cwd: WEB, stdio: 'ignore' });
    procs.push(preview);
    const web = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${web}/`).catch(() => null))?.ok, 30_000, 'preview');
    built = web;
    return web;
  }

  return {
    async agents_fork_base(browser) {
      await journey(browser, 8453, PUBLIC_RPC[8453], await build());
    },
    async agents_fork_robinhood(browser) {
      const upstream = process.env.OMEGA_FORK_UPSTREAM;
      if (!upstream) {
        results?.push({ name: 'agents_fork_robinhood:detail', ok: true, note: 'skipped: OMEGA_FORK_UPSTREAM is not set (a Robinhood Chain RPC with archive state)' });
        console.log('agents fork 4663: skipped, OMEGA_FORK_UPSTREAM is not set');
        return;
      }
      await journey(browser, 4663, upstream, await build());
    },
  };
}
