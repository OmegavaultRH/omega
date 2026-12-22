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
//  * v2 (agents_v2_fork_base / agents_v2_fork_robinhood): the v2 factory is not deployed yet, so the test DEPLOYS
//    OmegaAgentWalletFactoryV2 on the fork itself (from a synthetic deployer at nonce 0, so its address is known before
//    the app is built) and builds the app with that address added as agentWalletFactoryV2 (a temporary deployments file,
//    never the real records). Then: create a v2 wallet, deposit, the agent spends (rolling window shown), the agent's
//    request above the cap is approved in the page, another is rejected, a privacy note is registered (setNotes) and the
//    agent deposits into the live Omega privacy pool with it.
// Every transaction carries an explicit gas limit below 2^24 and uses less; the gas of each is reported. Nothing is sent
// to a real network.
import { spawn, execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { encodeAbiParameters, encodeFunctionData, getContractAddress, keccak256, parseAbi, toHex } from 'viem';
import { freePort } from './deploy-admin.mjs';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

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
const ETH_ASSET0 = '0x0000000000000000000000000000000000000000';
const CAP = 16_777_216n;
const WALLET_ABI = parseAbi([
  'function paused() view returns (bool)',
  'function cap(address asset) view returns (uint128 perTx, uint128 perPeriod, uint32 period, uint64 windowStart, uint128 spent)',
  'function agents() view returns (address[] a, uint64[] validUntil)',
  'function owner() view returns (address)',
  'function recipients() view returns (address[])',
]);
const FACTORY_ABI = parseAbi(['function isWallet(address) view returns (bool)']);
const V2_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'function proposalCount() view returns (uint64)',
  'function propose(Call[] calls, uint64 expiresAt) returns (bytes32)',
  'function execute(Call[] calls) returns (bytes[])',
  'function proposals(bytes32 hash) view returns (address agent, uint64 expiresAt, uint8 status, uint64 id)',
  'function isNote(uint256 note) view returns (bool)',
  'function remaining(address asset) view returns (uint256 perTx, uint256 inWindow, uint64 nextReleaseAt)',
  'event Proposed(bytes32 indexed hash, address indexed agent, uint64 id, uint64 expiresAt, Call[] calls)',
]);
const POOL_ABI = parseAbi(['function deposit(address asset, uint256 value, uint256 precommitment) payable returns (uint256)']);
/** Synthetic deployer of the v2 factory on the forks (no key; anvil impersonates it). Nonce 0, so the address is known. */
/** The v2 build opens the Privacy page (VITE_PRIVACY_TOOLS, a non-production build) to create the owner's notes file; the Base relayer is never called (aborted). */
const BASE_RELAYER = 'https://relay-base.omegavault.tech';
const V2_DEPLOYER = '0x000000000000000000000000000000000000a9e0';
const V2_FACTORY = getContractAddress({ from: V2_DEPLOYER, nonce: 0n }).toLowerCase();
const V2_ARTIFACT = fileURLToPath(new URL('../../../contracts/out/OmegaAgentWalletFactoryV2.sol/OmegaAgentWalletFactoryV2.json', import.meta.url));
const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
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
  const proc = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', upstream, ...forkBlockArgs(chainId, upstream), '--chain-id', String(chainId), '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', '--silent'], { stdio: 'ignore' });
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

/** Deploys OmegaAgentWalletFactoryV2 on the fork from the synthetic deployer; returns the gas it used. */
async function deployV2Factory(url, log) {
  execSync(`${path.join(FOUNDRY, 'forge')} build src/agents/OmegaAgentWalletFactoryV2.sol`, { cwd: CONTRACTS, stdio: 'ignore' });
  const bytecode = JSON.parse(readFileSync(V2_ARTIFACT, 'utf8')).bytecode.object;
  if (Number(await rpc(url, 'eth_getTransactionCount', [V2_DEPLOYER, 'latest'])) !== 0) throw new Error('the synthetic v2 deployer already has transactions on this fork');
  await rpc(url, 'anvil_setBalance', [V2_DEPLOYER, toHex(ETH)]);
  const hash = await rpc(url, 'eth_sendTransaction', [{ from: V2_DEPLOYER, data: bytecode, gas: toHex(16_000_000n) }]);
  const r = await waitFor(() => rpc(url, 'eth_getTransactionReceipt', [hash]), 60_000, 'v2 factory deployed');
  if (r.status !== '0x1' || r.contractAddress?.toLowerCase() !== V2_FACTORY) throw new Error(`v2 factory deployment failed (${r.status}, ${r.contractAddress})`);
  log(`OmegaAgentWalletFactoryV2 deployed on the fork at ${V2_FACTORY}: gasUsed ${BigInt(r.gasUsed)}`);
  return BigInt(r.gasUsed);
}

/** Sends a transaction from an impersonated synthetic account on the fork and waits for it. */
async function sendAs(url, from, to, data, value = 0n) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, value: toHex(value), gas: toHex(3_000_000n) }]);
  return waitFor(() => rpc(url, 'eth_getTransactionReceipt', [hash]), 60_000, `tx from ${from}`);
}

/** The deployments file of `chainId` with agentWalletFactoryV2 added, in a temporary file (for the forkdeployed build). */
async function deploymentsWithV2(chainId, dir) {
  const mod = await import(`../../../packages/chain/src/deployments.${chainId}.ts`);
  const f = mod[`DEPLOYMENTS_${chainId}`];
  const merged = { ...f, contracts: { ...f.contracts, agentWalletFactoryV2: V2_FACTORY } };
  const file = path.join(dir, `deployments.${chainId}.ts`);
  writeFileSync(file, `// E2E ONLY: deployments.${chainId}.ts plus the v2 agent wallet factory deployed on a local fork.\nexport const DEPLOYMENTS_${chainId} = ${JSON.stringify(merged, null, 2)};\n`);
  return file;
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
  async function journey(browser, chainId, upstream, web, v2 = false) {
    const log = (m) => console.log(`agents ${v2 ? 'v2 ' : ''}fork ${chainId}:`, m);
    const mod = await import(`../../../packages/chain/src/deployments.${chainId}.ts`);
    const factory = v2 ? V2_FACTORY : mod[`DEPLOYMENTS_${chainId}`].contracts.agentWalletFactory.toLowerCase();
    const fork = await startFork(procs, chainId, upstream, log);
    const url = fork.url;
    const gas = [];
    try {
      if (v2) gas.push(`deploy v2 factory ${await deployV2Factory(url, log)}`);
      expect((await rpc(url, 'eth_getCode', [factory, 'latest'])).length > 2, `${v2 ? 'v2' : 'real'} agent wallet factory ${factory} has code on the ${chainId} fork`);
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
        // v2: switched on to make the page's event searches fail the way Base's public RPC refuses them (-32011), so the
        // page has to fall back to the creation block, receipts and a transaction hash the owner looks up.
        const net = { refuseLogs: false };
        await c.route(`${PUBLIC_RPC[chainId]}/**`, async (route) => {
          const body = route.request().postData() ?? '';
          if (!net.refuseLogs || !body.includes('eth_getLogs')) return route.fallback();
          const one = (x) => ({ jsonrpc: '2.0', id: x.id, ...(x.method === 'eth_getLogs' ? { error: { code: -32011, message: 'request limit reached' } } : {}) });
          const j = JSON.parse(body);
          if (Array.isArray(j) || j.method !== 'eth_getLogs') return route.fallback();
          return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(one(j)) });
        });
        // Omega's agent wallet index is never asked about these fork-only wallets.
        await c.route('**/v1/agent-wallets/**', (route) => route.abort());
        await c.route(`${BASE_RELAYER}/**`, (route) => route.abort());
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
        await page.locator(v2 ? `[data-agent-factory-v2="${factory}"]` : `[data-agent-factory="${factory}"]`).waitFor({ state: 'attached', timeout: 30_000 }).catch((e) => fail('agents page', e));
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
        expect((await plan.getAttribute('data-version')) === (v2 ? '2' : '1'), `plan for a v${v2 ? 2 : 1} wallet`);
        if (v2) expect(/rolling/.test(planText) && /request/.test(planText), `v2 plan explains rolling limits and requests: ${planText.slice(0, 300)}`);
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

        if (v2) {
          await v2Steps({ url, page, card, wallet, chainId, step, fail, gas, log, net });
          if (!noShots) await page.screenshot({ path: `${SHOTS}/agents-v2-${chainId}-done.png`, fullPage: true });
          expect(errors.length === 0, `page errors: ${errors}`);
          const note = `fork of ${chainId}, v2 factory deployed on the fork at ${factory}: wallet ${wallet} created (createWallet ${created.used} gas), deposit, rolling window shown, request approved, request rejected, note registered, agent pool deposit with the note, request found by its transaction while the event search is refused, notes made in the page, one taken back and removed from the notes file, the other used by the agent and shown as used; gas: ${gas.join(', ')}`;
          log(note);
          results?.push({ name: `agents_v2_fork_${chainId}:detail`, ok: true, note });
          return;
        }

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

  /** v2 only: rolling window, approve and reject requests, privacy note, the agent's pool deposit with it. */
  async function v2Steps({ url, page, card, wallet, chainId, step, fail, gas, log, net }) {
    expect(Number(await call(url, wallet, V2_ABI, 'proposalCount')) === 0, 'a v2 wallet (answers proposalCount)');
    expect((await card.getAttribute('data-version')) === '2', 'the card shows a v2 wallet');
    await card.getByTestId('agent-rolling').waitFor({ timeout: 30_000 }).catch((e) => fail('rolling window note', e));
    await rpc(url, 'anvil_setBalance', [AGENT, toHex(ETH)]);
    const now = async () => BigInt((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);

    // The agent spends 0.01 ETH (its per-transaction cap) to the owner: counted in the rolling window.
    const send01 = encodeFunctionData({ abi: V2_ABI, functionName: 'execute', args: [[{ target: OWNER, value: ETH / 100n, data: '0x' }]] });
    const ex = await sendAs(url, AGENT, wallet, send01);
    expect(ex.status === '0x1', 'agent execute within the cap');
    gas.push(`agent execute 0.01 ETH ${BigInt(ex.gasUsed)}`);
    const [, inWindow, nextRelease] = await call(url, wallet, V2_ABI, 'remaining', [ETH_ASSET0]);
    expect(inWindow === (4n * ETH) / 100n && nextRelease > 0n, `rolling window: 0.04 ETH left, more frees up at ${nextRelease}`);
    await card.locator(`tr[data-asset="ETH"][data-counted="${ETH / 100n}"][data-left="${(4n * ETH) / 100n}"]`).waitFor({ timeout: 90_000 }).catch((e) => fail('rolling window counted in the page', e));
    expect(/frees up/.test(await card.locator('tr[data-asset="ETH"]').innerText()), 'the page says when more frees up');

    // A request above the cap (0.2 ETH to the owner): approved in the page by the owner.
    const ask = async (amount) => {
      const r = await sendAs(url, AGENT, wallet, encodeFunctionData({ abi: V2_ABI, functionName: 'propose', args: [[{ target: OWNER, value: amount, data: '0x' }], (await now()) + 3600n] }));
      expect(r.status === '0x1', 'agent propose');
      gas.push(`agent propose ${BigInt(r.gasUsed)}`);
      return r.logs.find((l) => l.address.toLowerCase() === wallet)?.topics[1];
    };
    const h1 = await ask(ETH / 5n);
    const req1 = card.locator(`[data-testid="agent-proposal"][data-hash="${h1}"]`);
    await req1.waitFor({ timeout: 120_000 }).catch(async (e) => fail(`request listed (requests block: ${await card.getByTestId('agent-proposals').getAttribute('data-state').catch(() => 'absent')} · ${(await card.getByTestId('agent-proposals').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)})`, e));
    expect(/Send 0\.2 ETH to/.test(await req1.innerText()), 'the request in plain words');
    const w0 = await ethOf(url, wallet);
    const ap = await step('approveProposal', () => req1.getByTestId('agent-proposal-approve').click(), wallet, card);
    expect(/Approve the agent’s request/.test(ap.words), `approve preview: ${ap.words.slice(0, 160)}`);
    expect((await call(url, wallet, V2_ABI, 'proposals', [h1]))[2] === 2, 'request executed on chain');
    expect(w0 - (await ethOf(url, wallet)) === ETH / 5n, 'exactly 0.2 ETH left the wallet');

    // Another request: rejected.
    const h2 = await ask(ETH / 4n);
    const req2 = card.locator(`[data-testid="agent-proposal"][data-hash="${h2}"]`);
    await req2.waitFor({ timeout: 120_000 }).catch((e) => fail('second request listed', e));
    await step('rejectProposal', () => req2.getByTestId('agent-proposal-reject').click(), wallet, card);
    expect((await call(url, wallet, V2_ABI, 'proposals', [h2]))[2] === 3, 'request rejected on chain');

    // A privacy note (the browser's notes file is locked here, so the precommitment is pasted), then the agent deposits with it.
    const note = BigInt(keccak256(toHex(`omega-e2e-note-${chainId}-${Date.now()}`))) % 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
    await card.getByRole('tab', { name: 'Privacy notes' }).click();
    await card.getByTestId('agent-notes-locked').waitFor({ timeout: 30_000 }).catch((e) => fail('locked notes hint', e));
    await card.getByTestId('agent-notes-manual').fill(note.toString());
    await step('setNotes', () => card.getByTestId('agent-notes-register').click(), wallet, card);
    expect((await call(url, wallet, V2_ABI, 'isNote', [note])) === true, 'note registered on chain');
    const pool = (await import(`../../../packages/chain/src/deployments.${chainId}.ts`))[`DEPLOYMENTS_${chainId}`].contracts.privacyPoolEth;
    if (pool) {
      const dep = encodeFunctionData({ abi: V2_ABI, functionName: 'execute', args: [[{ target: pool, value: (4n * ETH) / 1000n, data: encodeFunctionData({ abi: POOL_ABI, functionName: 'deposit', args: [ETH_ASSET0, (4n * ETH) / 1000n, note] }) }]] });
      const d = await sendAs(url, AGENT, wallet, dep);
      expect(d.status === '0x1', 'agent deposited 0.004 ETH into the live Omega privacy pool with the owner’s note');
      gas.push(`agent privacy pool deposit ${BigInt(d.gasUsed)}`);
      expect((await call(url, wallet, V2_ABI, 'isNote', [note])) === false, 'the note is used up');
      const again = await rpc(url, 'eth_call', [{ from: AGENT, to: wallet, data: dep }, 'latest']).then(() => 'ok', (e) => e.message);
      expect(again !== 'ok', 'a second deposit with the same note is refused');
    }

    // The network refuses every event search (as Base's public RPC does): the page says the list is partial, and the
    // owner looks the agent's request up by the transaction hash the agent reports (read from its receipt).
    net.refuseLogs = true;
    const h3tx = await (async () => {
      const r = await sendAs(url, AGENT, wallet, encodeFunctionData({ abi: V2_ABI, functionName: 'propose', args: [[{ target: OWNER, value: ETH / 10n, data: '0x' }], (await now()) + 3600n] }));
      expect(r.status === '0x1', 'agent propose (third)');
      return { hash: r.logs.find((l) => l.address.toLowerCase() === wallet)?.topics[1], tx: r.transactionHash };
    })();
    await card.getByTestId('agent-proposals-partial').waitFor({ timeout: 120_000 }).catch((e) => fail('partial requests note while the search is refused', e));
    expect((await card.locator(`[data-testid="agent-proposal"][data-hash="${h3tx.hash}"]`).count()) === 0, 'not listed before the lookup');
    await card.getByTestId('agent-proposal-tx').fill(h3tx.tx);
    await card.getByTestId('agent-proposal-tx-add').click();
    const req3 = card.locator(`[data-testid="agent-proposal"][data-hash="${h3tx.hash}"]`);
    await req3.waitFor({ timeout: 120_000 }).catch((e) => fail('request found by its transaction', e));
    expect(/Send 0\.1 ETH to/.test(await req3.innerText()), 'the looked-up request in plain words');
    await step('rejectProposal (looked up)', () => req3.getByTestId('agent-proposal-reject').click(), wallet, card);
    expect((await call(url, wallet, V2_ABI, 'proposals', [h3tx.hash]))[2] === 3, 'looked-up request rejected on chain');
    net.refuseLogs = false;

    // Notes made in the page: a notes file is created on the Privacy page (in-app navigation keeps it unlocked), two
    // notes are made and registered, one is taken back (and leaves the notes file once the chain says it is gone), the
    // agent deposits with the other, which the page then reads as used.
    const go = (to) => page.evaluate((t) => (history.pushState(null, '', t), dispatchEvent(new PopStateEvent('popstate'))), to);
    await go('/privacy');
    // The notes file lives with the privacy pools of the network under test (the other network's RPC is cut off here).
    const pn = page.getByRole('group', { name: 'Network for privacy' });
    if (await pn.count()) await pn.getByRole('button', { name: chainId === 8453 ? 'Base' : 'Robinhood Chain' }).click();
    // One notes file for both networks: where this build keeps Base privacy closed, it is opened from the Robinhood view.
    await page.locator('[data-testid="notes-unlock"], [data-testid="privacy-base-closed"]').first().waitFor({ timeout: 120_000 }).catch(async (e) => fail(`privacy page (multichain switch: ${await pn.count()}; top: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700)})`, e));
    if (await page.getByTestId('privacy-base-closed').count()) await pn.getByRole('button', { name: 'Robinhood Chain' }).click();
    await page.getByTestId('notes-unlock').waitFor({ timeout: 120_000 }).catch(async (e) => fail(`privacy notes form (${(await page.locator('[data-testid="privacy-base"], [data-testid="privacy-base-closed"], main section').first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)})`, e));
    await page.getByTestId('notes-pass').fill('e2e only: notes passphrase');
    await page.getByTestId('notes-pass2').fill('e2e only: notes passphrase');
    await page.getByRole('button', { name: 'Create encrypted notes file' }).click();
    await page.getByTestId('notes-open').waitFor({ timeout: 120_000 }).catch((e) => fail('notes file created', e));
    await go('/agents');
    await page.getByRole('group', { name: 'Network for agent wallets' }).getByRole('button', { name: chainId === 8453 ? 'Base' : 'Robinhood Chain' }).click();
    await card.locator('[data-testid="agent-caps"]').waitFor({ timeout: 60_000 }).catch((e) => fail('wallet card again', e));
    await card.getByRole('tab', { name: 'Privacy notes' }).click();
    await card.getByTestId('agent-notes-count').fill('2');
    await step('setNotes (made in the page)', () => card.getByTestId('agent-notes-make').click(), wallet, card);
    const made = card.locator('[data-testid="agent-note"]');
    await card.locator('[data-testid="agent-note"][data-state="waiting"]').nth(1).waitFor({ timeout: 120_000 }).catch((e) => fail('two waiting notes listed', e));
    expect((await made.count()) === 2, `two notes listed (${await made.count()})`);
    const pcs = await made.evaluateAll((els) => els.map((e) => e.getAttribute('data-precommitment')));
    for (const x of pcs) expect((await call(url, wallet, V2_ABI, 'isNote', [BigInt(x)])) === true, `note ${x.slice(0, 10)}… registered`);
    await card.locator(`[data-testid="agent-note"][data-precommitment="${pcs[0]}"]`).getByTestId('agent-note-pick').check();
    await step('setNotes (take back)', () => card.getByTestId('agent-notes-takeback').click(), wallet, card);
    expect((await call(url, wallet, V2_ABI, 'isNote', [BigInt(pcs[0])])) === false, 'taken back on chain');
    await card.getByTestId('agent-notes-cleaned').waitFor({ timeout: 120_000 }).catch((e) => fail('taken-back note removed from the notes file', e));
    await card.locator(`[data-testid="agent-note"][data-precommitment="${pcs[0]}"]`).waitFor({ state: 'detached', timeout: 60_000 }).catch((e) => fail('taken-back note gone from the list', e));
    if (pool) {
      const dep2 = encodeFunctionData({ abi: V2_ABI, functionName: 'execute', args: [[{ target: pool, value: (2n * ETH) / 1000n, data: encodeFunctionData({ abi: POOL_ABI, functionName: 'deposit', args: [ETH_ASSET0, (2n * ETH) / 1000n, BigInt(pcs[1])] }) }]] });
      const d2 = await sendAs(url, AGENT, wallet, dep2);
      expect(d2.status === '0x1', 'agent deposited with the note made in the page');
      gas.push(`agent pool deposit (page note) ${BigInt(d2.gasUsed)}`);
      await card.locator(`[data-testid="agent-note"][data-precommitment="${pcs[1]}"][data-state="used"]`).waitFor({ timeout: 120_000 }).catch((e) => fail('note shown as used', e));
    }
    log(`v2 steps done: ${gas.join(', ')}`);
  }

  let built = null;
  let builtV2 = null;
  async function buildV2() {
    if (builtV2) return builtV2;
    const dir = `${tmp}/agents-v2-deployments-${port}`;
    mkdirSync(dir, { recursive: true });
    const [d8453, d4663] = await Promise.all([deploymentsWithV2(8453, dir), deploymentsWithV2(4663, dir)]);
    const dist = `${tmp}/agents-v2-dist-${port + 1}`;
    execSync(`npx vite build --mode forkdeployed --outDir ${dist} --emptyOutDir`, { cwd: WEB, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_8453: d8453, OMEGA_E2E_DEPLOYMENTS_4663: d4663, VITE_PRIVACY_TOOLS: 'on', VITE_PRIVACY_RELAYER_URL_8453: BASE_RELAYER } });
    const preview = spawn('npx', ['vite', 'preview', '--port', String(port + 1), '--strictPort', '--host', '127.0.0.1', '--outDir', dist, '--bypass-lock'], { cwd: WEB, stdio: 'ignore' });
    procs.push(preview);
    const web = `http://127.0.0.1:${port + 1}`;
    await waitFor(async () => (await fetch(`${web}/`).catch(() => null))?.ok, 30_000, 'preview v2');
    builtV2 = web;
    return web;
  }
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
    async agents_v2_fork_base(browser) {
      await journey(browser, 8453, PUBLIC_RPC[8453], await buildV2(), true);
    },
    async agents_v2_fork_robinhood(browser) {
      const upstream = process.env.OMEGA_FORK_UPSTREAM;
      if (!upstream) {
        results?.push({ name: 'agents_v2_fork_robinhood:detail', ok: true, note: 'skipped: OMEGA_FORK_UPSTREAM is not set (a Robinhood Chain RPC with archive state)' });
        console.log('agents v2 fork 4663: skipped, OMEGA_FORK_UPSTREAM is not set');
        return;
      }
      await journey(browser, 4663, upstream, await buildV2(), true);
    },
  };
}
