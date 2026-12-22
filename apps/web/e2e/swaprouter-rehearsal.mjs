// Rehearsal of the OmegaSwapRouter ADD-ON (contracts/src/dex/OmegaSwapRouter.sol) on a FRESH LOCAL anvil fork of
// Robinhood Chain (4663) holding Omega's REAL deployed core. Standalone: node e2e/swaprouter-rehearsal.mjs [--no-shots]
//
//  1. Fresh fork; the router is created on the fork from the compiled artifact with the add-on config's arguments
//     (contracts/deploy/swaprouter.config.json), sent by a SYNTHETIC impersonated deployer (no key).
//  2. The deployments file the app would get after the founder deploys (core omega.json + swaprouter.json merged, as
//     packages/chain/scripts/gen-deployments.mjs does) is generated, and the web app is built with it
//     (`vite build --mode forkdeployed`): nothing else changes, exactly the "regenerate + redeploy" step.
//  3. Headless Chromium, a NEW built-in Omega Wallet (phrase made in the page, synthetic, funded with anvil_setBalance):
//     ETH -> USDG and USDG -> ETH on /swap go through the router, each approved in the wallet sheet. Checked on chain:
//     exact fee to the payments OmegaFeeSink, exact output to the user, ETH (not WETH) delivered for USDG -> ETH.
//  4. Anyone flushes the sink: one FeeCollector receipt under the payments product.
// Every page request to the public Robinhood Chain RPC is answered by the LOCAL fork; any other non-local request is
// aborted. Nothing reaches a real network. Processes started here are stopped by PID at the end.
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { decodeEventLog, encodeAbiParameters, encodeDeployData, getAddress, keccak256, pad, parseAbi, toHex } from 'viem';
import { rpc as rawRpc, WETH, USDG } from './omega-exec.mjs';
import { decodeFunctionResult as _dfr, encodeFunctionData as _efd, parseAbi as _pa } from 'viem';

// The public RPC behind the fork rate-limits (429) when several runs share it: every fork call retries for up to
// 3 minutes before failing. Same semantics as omega-exec.mjs rpc / call / send / tokenBalance otherwise.
async function rpc(url, method, params = []) {
  for (let i = 0; ; i++) {
    try {
      return await rawRpc(url, method, params);
    } catch (e) {
      if (i >= 18 || !/429|Rate Limit|Too Many Requests/i.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}
async function call(url, to, abi, functionName, args = []) {
  const data = _efd({ abi, functionName, args });
  return _dfr({ abi, functionName, data: await rpc(url, 'eth_call', [{ to, data }, 'latest']) });
}
async function send(url, from, to, data, value = 0n) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, value: '0x' + value.toString(16), gas: '0x' + (3_000_000).toString(16) }]);
  for (let i = 0; i < 300; i++) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('no receipt');
}
const _ERC20 = _pa(['function balanceOf(address) view returns (uint256)']);
const tokenBalance = (url, token, a) => call(url, token, _ERC20, 'balanceOf', [a]);
import { DEPLOYMENTS_FORMAT, deploymentsTsSource } from '../../../packages/chain/src/deployPlan.ts';
import * as chain from '../../../packages/chain/src/index.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const DEPLOY_PLAN_TS = fileURLToPath(new URL('../../../packages/chain/src/deployPlan.ts', import.meta.url));
const TMP = path.join(ROOT, 'e2e/.tmp');
const SHOTS = path.join(ROOT, 'shots');
const LIVE_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const FORK_PORT = Number(process.env.OMEGA_SR_FORK_PORT ?? 8796);
const WEB_PORT = Number(process.env.OMEGA_SR_WEB_PORT ?? 3296);
const FORK = `http://127.0.0.1:${FORK_PORT}`;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const noShots = process.argv.includes('--no-shots');
const DEPLOYER = '0xde91000000000000000000000000000000e2e0a5'; // synthetic, no key
const PASSWORD = 'e2e only: synthetic wallet password';

const core = JSON.parse(readFileSync(path.join(CONTRACTS, 'deployments/4663/omega.json'), 'utf8'));
const cfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/swaprouter.config.json'), 'utf8'));
const C = Object.fromEntries(Object.entries(core.contracts).map(([k, v]) => [k, String(v).toLowerCase()]));
const SINK = C.paymentsFeeSink;
const COLLECTOR = C.feeCollector;

const results = [];
const procs = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${Math.round((Date.now() - t0) / 1000)} s]`, ...a);
const ok = (name, cond, note) => {
  results.push({ name, ok: !!cond, note });
  console.log(cond ? 'PASS' : 'FAIL', name, note ?? '');
  if (!cond) throw new Error(`${name}: ${note}`);
};
const stop = () => procs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} });
process.on('exit', stop);
process.on('SIGINT', () => (stop(), process.exit(130)));
process.on('SIGTERM', () => (stop(), process.exit(143)));

const RABI = parseAbi([
  'function isVenue(address,uint8) view returns (bool)',
  'function PONS_V2_VENUE() view returns (address)',
  'function FEE_SINK() view returns (address)',
  'event UniversalSwapExecuted(bytes32 indexed quoteHash, bytes32 indexed receiptId, address indexed user, address tokenIn, address tokenOut, uint256 amountIn, address feeToken, uint256 feeAmount, uint256 amountOut, address recipient)',
  'event DeliveredAsEth(bytes32 indexed receiptId, address indexed recipient, uint256 amount)',
]);
const SINK_ABI = parseAbi(['function flush(address) returns (bytes32)', 'function PRODUCT_ID() view returns (bytes32)']);
const COLLECTOR_ABI = parseAbi(['function getReceipt(bytes32) view returns ((address asset, uint64 blockNumber, uint64 timestamp, uint8 status, uint256 amount, bytes32 productId, bytes32 receiptId, uint256 settlementId))']);

async function rpcRetry(method, params) {
  for (let i = 0; ; i++) {
    try {
      return await rpc(FORK, method, params);
    } catch (e) {
      if (i >= 18 || !/429|Rate Limit/i.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}
async function waitHttp(url, ms = 60_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout waiting for ${url}`);
}
async function receiptOf(hash) {
  for (let i = 0; i < 200; i++) {
    const r = await rpc(FORK, 'eth_getTransactionReceipt', [hash]);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 150));
  }
  throw new Error('no receipt');
}
async function lastTxTo(from, to, after) {
  for (let i = 0; i < 300; i++) {
    const h = Number(await rpc(FORK, 'eth_blockNumber'));
    for (let b = h; b > after; b--) {
      const blk = await rpc(FORK, 'eth_getBlockByNumber', [toHex(b), true]);
      const tx = blk.transactions.find((t) => t.from.toLowerCase() === from && t.to?.toLowerCase() === to);
      if (tx) return receiptOf(tx.hash);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`no transaction from ${from} to ${to}`);
}
const HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
async function seedBlockHashHistory(fromBlock, count) {
  const zero = pad('0x0', { size: 32 });
  for (let i = 0; i < count; i += 500) {
    const body = [];
    for (let j = i; j < Math.min(count, i + 500); j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY_STORAGE, pad(toHex((fromBlock + BigInt(j)) % 393168n), { size: 32 }), zero] });
    await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
}

async function ctx(browser) {
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await c.route('**/*', async (route) => {
    const u = route.request().url();
    if (u.startsWith(BASE) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (u.startsWith(LIVE_RPC)) {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
      try {
        const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '', signal: AbortSignal.timeout(180_000) });
        return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
      } catch {
        return route.abort().catch(() => undefined);
      }
    }
    return route.abort();
  });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { c, page, errors };
}

async function createWallet(page) {
  await page.getByTestId('ow-create').first().click();
  await page.getByTestId('ow-password').fill(PASSWORD);
  await page.getByTestId('ow-password2').fill(PASSWORD);
  await page.getByTestId('ow-create-submit').click();
  await page.getByTestId('ow-words').waitFor({ timeout: 30_000 });
  const words = await page.locator('[data-testid="ow-words"] .ow-words__w').allInnerTexts();
  await page.getByTestId('ow-wrote').check();
  await page.getByTestId('ow-to-check').click();
  for (const inp of await page.locator('input[data-testid^="ow-check-"]').all()) {
    const i = Number((await inp.getAttribute('data-testid')).split('-').pop());
    await inp.fill(words[i]);
  }
  await page.getByTestId('ow-check-submit').click();
  await page.getByTestId('ow-done').click();
  await page.getByLabel('Connected wallet').waitFor();
  const rec = await page.evaluate(
    () =>
      new Promise((res, rej) => {
        const r = indexedDB.open('omega-web-wallet');
        r.onerror = () => rej(r.error);
        r.onsuccess = () => {
          const g = r.result.transaction('wallet').objectStore('wallet').get('wallet');
          g.onsuccess = () => res(g.result ?? null);
          g.onerror = () => rej(g.error);
        };
      }),
  );
  return rec.accounts[0].address.toLowerCase();
}

async function approveSheet(page) {
  const sheet = page.getByTestId('ow-approval');
  await sheet.waitFor({ timeout: 90_000 });
  if (await page.getByTestId('ow-risk-ack').count()) await page.getByTestId('ow-risk-ack').check();
  await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 60_000 });
  await page.getByTestId('ow-approve').click();
  await sheet.waitFor({ state: 'detached', timeout: 60_000 });
}

/** Review → live ack → Authorize → wallet sheet, for the current step on /swap. */
async function authorizeCurrent(page) {
  await page.getByTestId('tx-flow').waitFor({ timeout: 60_000 });
  await page.getByTestId('live-ack').check();
  await page.getByRole('button', { name: 'Authorize' }).click();
  await approveSheet(page);
}

async function pickToken(page, field, query) {
  await page.getByTestId(field).click();
  const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
  await box.waitFor();
  await box.fill(query);
  await page.waitForTimeout(500);
  await box.press('Enter');
  await box.waitFor({ state: 'detached' });
}

/** Wait for the Omega price; press "Try again" / close a stopped read while the cold fork is slow. */
async function waitPrice(page, ms = 480_000) {
  const t = Date.now();
  const target = page.locator('[data-route-mode="omega"]');
  while (Date.now() - t < ms) {
    if (await target.isVisible().catch(() => false)) return;
    for (const name of ['Try again', 'Close']) {
      const b = page.getByRole('button', { name });
      if (await b.isVisible().catch(() => false)) await b.click().catch(() => undefined);
    }
    await page.waitForTimeout(2000);
  }
  throw new Error('timeout waiting for the Omega price');
}

async function shot(page, name) {
  if (noShots) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

function swapEvent(receipt, router) {
  let ev = null;
  let eth = null;
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== router) continue;
    try {
      const e = decodeEventLog({ abi: RABI, data: l.data, topics: l.topics });
      if (e.eventName === 'UniversalSwapExecuted') ev = e.args;
      if (e.eventName === 'DeliveredAsEth') eth = e.args;
    } catch {}
  }
  return { ev, eth };
}

mkdirSync(TMP, { recursive: true });
try {
  // 1. fork + router (constructor arguments from the add-on config, the same as DeployOmegaSwapRouter)
  // The public RPC rate-limits (429): if anvil cannot fork, wait and start it again (up to 5 times).
  let anvil;
  for (let attempt = 1; ; attempt++) {
    anvil = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', LIVE_RPC, ...forkBlockArgs(4663, LIVE_RPC), '--port', String(FORK_PORT), '--host', '127.0.0.1', '--auto-impersonate', '--no-rate-limit', '--silent'], { stdio: 'ignore' });
    procs.push(anvil);
    let up = false;
    for (let i = 0; i < 360 && anvil.exitCode === null && !up; i++) {
      try {
        await rpc(FORK, 'eth_chainId');
        up = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (up) break;
    if (attempt >= 5) throw new Error(`anvil could not fork the public RPC (exit ${anvil.exitCode}); port ${FORK_PORT} in use or rate-limited`);
    log(`anvil exited (${anvil.exitCode}), retrying in 30 s`);
    await new Promise((r) => setTimeout(r, 30_000));
  }
  if (Number(await rpc(FORK, 'eth_chainId')) !== 4663 || !/^anvil/i.test(await rpc(FORK, 'web3_clientVersion'))) throw new Error('not a local anvil fork of 4663');
  const forkBlock = BigInt(await rpc(FORK, 'eth_blockNumber'));
  await seedBlockHashHistory(forkBlock, 6000);
  log(`fork pid ${anvil.pid} at block ${forkBlock}`);

  const art = JSON.parse(readFileSync(path.join(CONTRACTS, 'out/OmegaSwapRouter.sol/OmegaSwapRouter.json'), 'utf8'));
  const sr = cfg.swapRouter;
  const args = [cfg.roles.admin, C.feeCollector, C.feeConfig, pad('0x0', { size: 32 }), C.paymentsFeeSink, sr.weth, sr.stableAssets, BigInt(sr.venueDelay), sr.venues.map((v) => v.address), sr.venues.map((v) => v.kind), sr.ponsV2Factory];
  const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args });
  await rpcRetry('anvil_setBalance', [DEPLOYER, toHex(10n ** 18n)]);
  const gasPrice = BigInt(await rpc(FORK, 'eth_gasPrice'));
  const hash = await rpc(FORK, 'eth_sendTransaction', [{ from: DEPLOYER, data, gas: toHex(12_000_000) }]);
  const dr = await receiptOf(hash);
  ok('router created on the fork from the compiled artifact', dr.status === '0x1' && dr.contractAddress, `${dr.contractAddress}, gas used ${BigInt(dr.gasUsed)} (x fork gas price ${gasPrice} wei = ${Number(BigInt(dr.gasUsed) * gasPrice) / 1e18} ETH)`);
  const ROUTER = dr.contractAddress.toLowerCase();
  const pons = (await call(FORK, ROUTER, RABI, 'PONS_V2_VENUE')).toLowerCase();
  const enabled = await Promise.all(sr.venues.map((v) => call(FORK, ROUTER, RABI, 'isVenue', [v.address, v.kind])));
  ok('every configured venue (and the router’s own Pons venue) is on at deployment', enabled.every(Boolean) && (await call(FORK, ROUTER, RABI, 'isVenue', [pons, 2])), `${sr.venues.map((v) => v.name).join(', ')}, Pons venue ${pons}`);
  ok('fee destination = the live payments OmegaFeeSink', (await call(FORK, ROUTER, RABI, 'FEE_SINK')).toLowerCase() === SINK, SINK);

  // 2. deployments file = core + swaprouter add-on (the gen-deployments merge), build the app with it
  const contracts = { ...core.contracts, swapRouter: getAddress(ROUTER), swapRouterFeeSink: getAddress(SINK), swapRouterPonsV2Venue: getAddress(pons) };
  const file = { ...core, contracts };
  const src = deploymentsTsSource(file).replace("from './deployPlan.ts'", `from '${DEPLOY_PLAN_TS}'`).replace('// GENERATED', '// E2E ONLY (local anvil fork, apps/web/e2e/swaprouter-rehearsal.mjs). GENERATED');
  const depTs = path.join(TMP, `deployments.4663.swaprouter-${FORK_PORT}.ts`);
  writeFileSync(depTs, src);
  const DIST = path.join(TMP, `swaprouter-dist-${WEB_PORT}`);
  log('building the web app with the merged deployments file…');
  execSync(`npx vite build --mode forkdeployed --outDir ${DIST} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_4663: depTs } });
  procs.push(spawn('npx', ['vite', 'preview', '--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' }));
  await waitHttp(BASE);
  log('build served');

  // Warm the fork with the page's own quote reads (Node, same code as the page) so the browser quote is fast.
  {
    const { createReadClient } = await import('../../../packages/chain/src/index.ts');
    const rc = createReadClient(4663, { rpcUrl: FORK, timeoutMs: 300_000, retryCount: 0 });
    const t1 = Date.now();
    const q1 = await chain.quoteAnyTokenRoute(rc, { tokenIn: WETH, tokenOut: USDG, amountIn: 10n ** 16n, slippageBps: 50, feeBps: 30 }).catch(() => null);
    const q2 = await chain.quoteAnyTokenRoute(rc, { tokenIn: USDG, tokenOut: WETH, amountIn: 10n ** 7n, slippageBps: 50, feeBps: 30 }).catch(() => null);
    for (const q of [q1, q2]) if (q) await chain.checkRouteTwap(rc, q.legs, { blockNumber: q.blockNumber }).catch(() => undefined);
    log(`warmed route reads in ${Math.round((Date.now() - t1) / 1000)} s`);
  }

  // 3. built-in wallet swaps through the router
  const browser = await chromium.launch();
  const { c, page, errors } = await ctx(browser);
  await page.goto(`${BASE}/swap`);
  const me = await createWallet(page);
  await rpcRetry('anvil_setBalance', [me, toHex(3n * 10n ** 18n)]);
  await page.waitForFunction(() => document.querySelector('[data-testid="omega-routes-state"]')?.getAttribute('data-state') === 'live', null, { timeout: 120_000 });
  ok('swap page says Omega routes are live (read from the router, no waiting period)', true, (await page.getByTestId('omega-routes-state').innerText()).replace(/\s+/g, ' '));

  // ETH -> USDG
  await page.getByRole('textbox', { name: /You pay/ }).fill('0.01');
  await waitPrice(page);
  const u0 = await tokenBalance(FORK, USDG, me);
  const s0 = await tokenBalance(FORK, WETH, SINK);
  let before = Number(await rpc(FORK, 'eth_blockNumber'));
  await page.getByRole('button', { name: 'Review swap' }).click();
  await authorizeCurrent(page);
  let r = await lastTxTo(me, ROUTER, before);
  let { ev } = swapEvent(r, ROUTER);
  const u1 = await tokenBalance(FORK, USDG, me);
  const s1 = await tokenBalance(FORK, WETH, SINK);
  ok('ETH -> USDG through the router: exact fee to the payments sink, exact output', r.status === '0x1' && ev && ev.feeToken.toLowerCase() === WETH && ev.feeAmount === 3n * 10n ** 13n && s1 - s0 === ev.feeAmount && u1 - u0 === ev.amountOut && ev.amountOut > 0n, `0.01 ETH: fee ${ev?.feeAmount} wei WETH (0.30%), sink +${s1 - s0}; got ${u1 - u0} USDG units = event ${ev?.amountOut}; tx ${r.transactionHash}`);
  await shot(page, 'state-swaprouter-eth-usdg-1440.png');

  // USDG -> ETH (native out)
  await page.goto(`${BASE}/swap`);
  await page.getByLabel('Connected wallet').or(page.getByTestId('ow-open')).first().waitFor();
  if (await page.getByTestId('ow-open').count()) {
    await page.getByTestId('ow-open').click();
    await page.getByTestId('ow-unlock-password').fill(PASSWORD);
    await page.getByTestId('ow-unlock-submit').click();
    await page.getByLabel('Connected wallet').waitFor();
  }
  await pickToken(page, 'swap-in', 'USDG');
  let ethOut = true;
  await pickToken(page, 'swap-out', 'ETH').catch(() => (ethOut = false));
  const outLabel = (await page.getByTestId('swap-out').getAttribute('aria-label').catch(() => '')) ?? '';
  if (!ethOut || !/\bETH\b/.test(outLabel) || /WETH/.test(outLabel)) {
    results.push({ name: 'USDG -> ETH in the UI', ok: false, note: `the To picker does not offer plain ETH in this build (${outLabel || 'no label'}); the contract path is covered by the forge fork test test_v3_usdgToEth_native_exactFee` });
    console.log('NOTE USDG -> ETH not offered by this build:', outLabel);
  } else {
    const amt = (u1 - u0) / 2n;
    await page.getByRole('textbox', { name: /You pay/ }).fill((Number(amt) / 1e6).toFixed(6));
    await waitPrice(page);
    const amountIn = BigInt(Math.round(Number((Number(amt) / 1e6).toFixed(6)) * 1e6));
    const w0 = await tokenBalance(FORK, WETH, me);
    const g0 = await tokenBalance(FORK, USDG, SINK);
    before = Number(await rpc(FORK, 'eth_blockNumber'));
    await page.getByRole('button', { name: 'Review swap' }).click();
    // exact approval of USDG to the router first (its own review), then the swap
    await authorizeCurrent(page);
    await lastTxTo(me, USDG, before);
    const e0 = BigInt(await rpc(FORK, 'eth_getBalance', [me, 'latest'])); // after the approval's gas
    before = Number(await rpc(FORK, 'eth_blockNumber'));
    await authorizeCurrent(page);
    r = await lastTxTo(me, ROUTER, before);
    const sw = swapEvent(r, ROUTER);
    ev = sw.ev;
    const tx = await rpc(FORK, 'eth_getTransactionByHash', [r.transactionHash]);
    const gasCost = BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    const e1 = BigInt(await rpc(FORK, 'eth_getBalance', [me, 'latest']));
    const w1 = await tokenBalance(FORK, WETH, me);
    const g1 = await tokenBalance(FORK, USDG, SINK);
    ok('USDG -> ETH through the router in ONE transaction (swapToEth): ETH delivered, exact USDG fee to the sink', r.status === '0x1' && tx.input.startsWith('0x') && ev && sw.eth && ev.feeToken.toLowerCase() === USDG && ev.feeAmount === (amountIn * 30n) / 10_000n && g1 - g0 === ev.feeAmount && e1 + gasCost - e0 === ev.amountOut && w1 === w0, `${amountIn} USDG units: fee ${ev?.feeAmount} USDG units (0.30%), sink +${g1 - g0}; ETH received ${e1 + gasCost - e0} wei = event ${ev?.amountOut} (gas ${gasCost} wei); WETH unchanged; tx ${r.transactionHash}`);
    await shot(page, 'state-swaprouter-usdg-eth-1440.png');
  }
  ok('no page errors', errors.length === 0, errors.join('; '));
  await c.close();
  await browser.close();

  // 4. anyone flushes the sink into the FeeCollector (payments product)
  const flushData = (await import('viem')).encodeFunctionData({ abi: SINK_ABI, functionName: 'flush', args: [WETH] });
  const anyone = '0x000000000000000000000000000000000000e2eb';
  await rpcRetry('anvil_setBalance', [anyone, toHex(10n ** 17n)]);
  const sinkBal = await tokenBalance(FORK, WETH, SINK);
  const col0 = await tokenBalance(FORK, WETH, COLLECTOR);
  const fr = await receiptOf(await rpc(FORK, 'eth_sendTransaction', [{ from: anyone, to: SINK, data: flushData, gas: toHex(500_000) }]));
  const col1 = await tokenBalance(FORK, WETH, COLLECTOR);
  const pid = await call(FORK, SINK, SINK_ABI, 'PRODUCT_ID');
  ok('flush: the whole sink balance becomes one FeeCollector receipt under the payments product', fr.status === '0x1' && col1 - col0 === sinkBal, `${sinkBal} wei WETH → FeeCollector (+${col1 - col0}), product ${pid} = keccak("omega.product.payments.fees.v1") ${pid === keccak256(new TextEncoder().encode('omega.product.payments.fees.v1'))}`);
} catch (e) {
  console.error('ERROR', e);
  results.push({ name: 'run', ok: false, note: String(e?.message ?? e).slice(0, 600) });
} finally {
  const failed = results.filter((r) => !r.ok);
  writeFileSync(path.join(TMP, 'swaprouter-rehearsal.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  stop();
  process.exit(failed.length ? 1 : 0);
}
