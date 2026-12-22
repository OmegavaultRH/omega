// GO-LIVE REHEARSAL of the privacy add-on on a FRESH LOCAL anvil fork of Robinhood Chain (4663) holding Omega's REAL
// deployed core. Standalone: node apps/web/e2e/privacy-golive.mjs [--no-shots] [--keep]
// LOCAL ONLY: nothing is sent to a real network; every key below is generated here for this run and thrown away.
//
//  1. Fresh fork at the current block. Throwaway keys for the privacy operator (ASP postman) and the relayer's gas
//     signer. A copy of contracts/deploy/privacy.config.json gets the operator's address (the only founder input).
//  2. contracts/script/deploy/plan.mjs --privacy makes the plan against this fork, exactly as the founder's plan is made,
//     for the founder's real add-on deployer 0x887e…e539 (impersonated on the fork; no key exists here).
//  3. The CURRENT app build (production state of the repo) signs every step on /admin/deploy through an injected wallet
//     that forwards to the fork (the founder's own wallet in real life), runs the page's verification, then the
//     privacy admin 0xE5f3…c12c sends acceptAdmin from the same page ("Send from this wallet"). The deployments file is
//     taken from the page (what the founder saves as contracts/deployments/4663/privacy.json).
//  4. VerifyOmegaPrivacy (forge, read-only) against that very file; gen-deployments.mjs merges it with the core and
//     swap router files (temp copies) and writes the deployments TS + the add-on flags; the app is rebuilt from them
//     with the PLONK proving keys published by apps/web/scripts/privacy-keys.mjs (sha256-pinned).
//  5. The relayer (services/relayer, live mode, public jobs, ASP on) starts with the throwaway keys and the page's
//     deployments file (no pool or start-block overrides).
//  6. Headless Chromium, a NEW built-in Omega Wallet: deposit ETH → ASP root published → private withdrawal through the
//     relayer → private send to a receive code → shielded swap ETH → USDG pool → private bridge-out (see Limits) → group
//     swap shown as not available (one token pool) → emergency exit (ragequit); Quantum pool: deposit → withdrawal from the wallet (PLONK +
//     ML-DSA-65) → exit. Then fees are flushed and must reach the FeeCollector exactly.
// Limits (anvil): anvil 1.10 answers ArbSys(0x64) calls itself with a PrecompileError (no ArbOS), so the bridge-out is
// proved in the app and its exact relayer request executed in Foundry's EVM, where a stand-in at 0x64 records the call
// (value and L1 recipient checked); the core OmegaSwapFeeAdapter's SwapRouter02 proposal gets its ETA set to 1 when the mainnet ETA has not passed yet, then
// ANY account calls enableRouter (as anyone may on mainnet after the ETA).
// Every page request to the public RPC is answered by the LOCAL fork; any other non-local request is aborted.
import { spawn, spawnSync, execSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, pad, parseAbi, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mockWalletScript } from './mocks.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CONTRACTS = path.join(REPO, 'contracts');
const DEPLOY_PLAN_TS = path.join(REPO, 'packages/chain/src/deployPlan.ts');
const TMP = path.join(ROOT, 'e2e/.tmp/golive');
const SHOTS = path.join(ROOT, 'shots');
const LIVE_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const RELAY_ORIGIN = 'https://relay.omegavault.tech';
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const noShots = process.argv.includes('--no-shots');
const keep = process.argv.includes('--keep');

// The founder's real accounts (addresses only; impersonated on the LOCAL fork, no key exists here).
const DEPLOYER = '0x887e7671Bc6eFF92fC48B96E36cc80E06f4be539';
const PRIVACY_ADMIN = '0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c';
// Throwaway keys for this run only.
const keys = { asp: generatePrivateKey(), signer: generatePrivateKey() };
const ASP = privateKeyToAccount(keys.asp);
const SIGNER = privateKeyToAccount(keys.signer);
const PASSWORD = 'e2e only: synthetic wallet password';
const NOTES_PASS = 'e2e only: notes passphrase';
const R1 = '0x000000000000000000000000000000000000e3b1'; // synthetic recipients (no key)
const R3 = '0x000000000000000000000000000000000000e3b3';
const L1R = '0x000000000000000000000000000000000000e3b5';
const ANYONE = '0x000000000000000000000000000000000000e3ee';
const ARBSYS = '0x0000000000000000000000000000000000000064';
const NATIVE = '0x0000000000000000000000000000000000000000';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const SWAP_ROUTER02 = '0xcaf681a66d020601342297493863e78c959e5cb2';
/** Robinhood Chain eth_gasPrice on 2026-12-17 (base fee 0.0202 gwei + tip). */
const MAINNET_GAS_PRICE = 20_400_000n;
const BPS = { deposit: 25n, relayMargin: 10n, swapTotal: 50n, swapAdapter: 30n };
const feeOf = (v, bps) => (v * bps) / 10_000n;

const core = JSON.parse(readFileSync(path.join(CONTRACTS, 'deployments/4663/omega.json'), 'utf8'));
const C = Object.fromEntries(Object.entries(core.contracts).map(([k, v]) => [k, String(v).toLowerCase()]));

const results = [];
const gasRows = [];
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

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
const BANNED_PORTS = new Set([3150, 3200, 3500, 3600, 3700]);
async function port() {
  for (;;) {
    const p = await freePort();
    if (!BANNED_PORTS.has(p)) return p;
  }
}

let FORK = '';
async function rpc(method, params = [], url = FORK) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(300_000) });
    const j = await r.json();
    if (j.error) {
      if (i < 18 && /429|403|rate limit|too many|Just a moment/i.test(j.error.message)) {
        await new Promise((res) => setTimeout(res, 10_000));
        continue;
      }
      throw new Error(`${method}: ${j.error.message}`);
    }
    return j.result;
  }
}
async function call(to, abi, functionName, args = []) {
  const data = encodeFunctionData({ abi, functionName, args });
  return decodeFunctionResult({ abi, functionName, data: await rpc('eth_call', [{ to, data }, 'latest']) });
}
async function receiptOf(hash) {
  for (let i = 0; i < 600; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 150));
  }
  throw new Error('no receipt');
}
async function send(from, to, data, value = 0n, gas = 3_000_000) {
  const r = await receiptOf(await rpc('eth_sendTransaction', [{ from, to, data, value: toHex(value), gas: toHex(gas) }]));
  if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
  return r;
}
const ethBal = async (a) => BigInt(await rpc('eth_getBalance', [a, 'latest']));
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const tokBal = (t, a) => call(t, ERC20, 'balanceOf', [a]);

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}
async function waitHttp(url, ms = 120_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout waiting for ${url}`);
}
async function until(fn, ms, what) {
  const t = Date.now();
  let last;
  while (Date.now() - t < ms) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timeout waiting for ${what}${typeof last === 'string' ? ` (${last})` : ''}`);
}

const POOL = parseAbi([
  'function accruedFees() view returns (uint256)',
  'function aspRoot() view returns (uint256)',
  'function flushFees()',
  'function ASP_POSTMAN() view returns (address)',
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'event Ragequit(address indexed depositor, uint256 label, uint256 commitment, uint256 value, uint256 nullifierHash)',
]);
const EVENTS = parseAbi([
  'event ShieldedSwap(address indexed outputPool, address tokenIn, address tokenOut, uint256 amountIn, uint256 feeAmount, uint256 amountOut, bytes32 receiptId)',
  'event BatchExecuted(bytes32 indexed id, uint256 totalIn, uint256 totalOut)',
  'event IntentAdded(bytes32 indexed id, uint256 index, address pool, uint256 amount)',
]);
const REGISTRY = parseAbi(['function admin() view returns (address)', 'function pendingAdmin() view returns (address)']);
const SINK = parseAbi(['function flush(address asset) returns (bytes32)']);
const BATCH = parseAbi(['function execute(bytes32 id, bool[] include) returns (uint256)', 'function EPOCH_LENGTH() view returns (uint64)', 'function batches(bytes32) view returns (address tokenIn, address tokenOut, address outputPool, address router, uint24 poolFee, uint64 epoch, bool executed, uint256 totalIn)']);
const ADAPTER = parseAbi(['function routerEta(address) view returns (uint64)', 'function routerEnabled(address) view returns (bool)', 'function enableRouter(address)']);
const ROUTER02 = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)']);

async function logsOf(address, fromBlock) {
  const ls = await rpc('eth_getLogs', [{ address, fromBlock: toHex(fromBlock), toBlock: 'latest' }]);
  return ls.flatMap((l) => {
    for (const abi of [POOL, EVENTS]) {
      try {
        return [{ ...decodeEventLog({ abi, data: l.data, topics: l.topics }), tx: l.transactionHash }];
      } catch {}
    }
    return [];
  });
}

// ------------------------------------------------------------------------------------------------ browser helpers
async function context(browser, base, { wallet, relayer } = {}) {
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  if (wallet) {
    await c.addInitScript({ content: mockWalletScript(wallet) });
    // anvil's eth_gasPrice adds a 1 gwei tip; Robinhood Chain answers ~0.0204 gwei. The injected wallet stands for the
    // founder's wallet on mainnet: it quotes and pays the mainnet-like price, so the funding amounts are tested as is.
    await c.exposeFunction('__e2eRpc', async (method, params) => {
      if (method === 'eth_gasPrice') return { jsonrpc: '2.0', id: 1, result: toHex(MAINNET_GAS_PRICE) };
      if (method === 'eth_sendTransaction' && params?.[0] && !params[0].gasPrice && !params[0].maxFeePerGas) params = [{ ...params[0], gasPrice: toHex(MAINNET_GAS_PRICE) }, ...params.slice(1)];
      const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return r.json();
    });
  }
  const relayCalls = [];
  await c.route('**/*', async (route) => {
    const req = route.request();
    const u = req.url();
    if (u.startsWith(base) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    const cors = { 'access-control-allow-origin': base, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, idempotency-key', vary: 'Origin' };
    if (u.startsWith(LIVE_RPC)) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'access-control-allow-origin': '*' } });
      try {
        const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.postData() ?? '', signal: AbortSignal.timeout(180_000) });
        return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
      } catch {
        return route.abort().catch(() => undefined);
      }
    }
    // The app's default relayer origin is answered by the LOCAL relayer service.
    if (relayer && u.startsWith(RELAY_ORIGIN)) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const p = new URL(u);
      relayCalls.push(`${req.method()} ${p.pathname}`);
      try {
        const r = await fetch(`${relayer}${p.pathname}${p.search}`, { method: req.method(), headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7', ...(req.headers()['idempotency-key'] ? { 'idempotency-key': req.headers()['idempotency-key'] } : {}) }, ...(req.method() === 'POST' ? { body: req.postData() ?? '' } : {}), signal: AbortSignal.timeout(180_000) });
        const text = await r.text();
        if (r.status >= 400) console.log(`relayer ${req.method()} ${p.pathname} → ${r.status}: ${text.slice(0, 600)}`);
        return route.fulfill({ status: r.status, contentType: 'application/json', headers: cors, body: text });
      } catch {
        return route.abort().catch(() => undefined);
      }
    }
    return route.abort();
  });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { c, page, errors, relayCalls };
}

async function shot(page, name) {
  if (noShots) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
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

/** Review → live ack → Authorize → the built-in wallet's own approval sheet. */
async function authorizeBuiltin(page) {
  await page.getByTestId('tx-flow').last().waitFor({ timeout: 120_000 });
  const ack = page.getByTestId('live-ack');
  if (await ack.count()) await ack.last().check();
  const auth = page.getByRole('button', { name: 'Authorize' }).last();
  await until(async () => !(await auth.isDisabled()), 30_000, `Authorize enabled (${(await page.getByTestId('tx-flow').last().innerText()).replace(/\s+/g, ' ').slice(0, 300)})`);
  await auth.click();
  const sheet = page.getByTestId('ow-approval');
  await sheet.waitFor({ timeout: 90_000 });
  if (await page.getByTestId('ow-risk-ack').count()) await page.getByTestId('ow-risk-ack').check();
  await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 60_000 });
  await page.getByTestId('ow-approve').click();
  await sheet.waitFor({ state: 'detached', timeout: 60_000 });
}

async function selectOptionContaining(page, testid, ...parts) {
  const sel = page.getByTestId(testid);
  await until(async () => (await sel.locator('option').allInnerTexts()).some((t) => parts.every((p) => t.includes(p))), 60_000, `option ${parts.join(' + ')} in ${testid}`);
  const opts = await sel.locator('option').evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent ?? '' })));
  await sel.selectOption(opts.find((o) => parts.every((p) => o.t.includes(p))).v);
}
const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();
async function prove(page, testid) {
  await page.getByTestId('action-ack').check();
  const self = page.getByTestId('selfrelay-ack');
  if (await self.count()) await self.check();
  await page.getByTestId('action-prove').click();
  await page.getByTestId(testid).or(page.getByTestId('action-error')).first().waitFor({ timeout: 300_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(`action error: ${await page.getByTestId('action-error').innerText()}`);
}
async function submitRelayed(page) {
  await page.getByTestId('action-submit').click();
  await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 180_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(await page.getByTestId('action-error').innerText());
}
async function refreshNotes(page) {
  await page.getByTestId('notes-refresh').click();
  await page.getByTestId('notes-incoming').getByText(/updated/).waitFor({ timeout: 90_000 });
}

// ------------------------------------------------------------------------------------------------ main
mkdirSync(TMP, { recursive: true });
const WORK_REL = `deployments/.golive-${process.pid}`; // inside contracts/ (forge fs_permissions)
const WORK = path.join(CONTRACTS, WORK_REL);
mkdirSync(WORK, { recursive: true });
const summary = { at: new Date().toISOString() };
try {
  // ---------------------------------------------------------------- 1. fork + founder input
  const forkPort = await port();
  FORK = `http://127.0.0.1:${forkPort}`;
  for (let attempt = 1; ; attempt++) {
    // Latest block on purpose (not tests/fork-blocks.json): the plan is made for the founder's real deployer, whose
    // current nonce decides the addresses.
    const anvil = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', LIVE_RPC, '--port', String(forkPort), '--host', '127.0.0.1', '--auto-impersonate', '--no-rate-limit', '--base-fee', '20000000', '--gas-price', '20400000', '--silent'], { stdio: 'ignore' });
    procs.push(anvil);
    let up = false;
    for (let i = 0; i < 360 && anvil.exitCode === null && !up; i++) {
      try {
        await rpc('eth_chainId');
        up = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (up) break;
    if (attempt >= 5) throw new Error('anvil could not fork the public RPC');
    await new Promise((r) => setTimeout(r, 30_000));
  }
  if (Number(await rpc('eth_chainId')) !== 4663 || !/^anvil/i.test(await rpc('web3_clientVersion'))) throw new Error('not a local anvil fork of 4663');
  const forkBlock = Number(await rpc('eth_blockNumber'));
  // ArbSys probe: the LIVE precompile answers arbChainID() = 4663; the fork gets a stand-in (anvil has no ArbOS).
  const live = BigInt(await rpc('eth_call', [{ to: ARBSYS, data: '0xd127f54a' }, 'latest'], LIVE_RPC));
  await rpc('anvil_setCode', [ARBSYS, '0x61123760005260206000f3']);
  ok('fork of 4663 with the live core; ArbSys checked on the live RPC', live === 4663n, `block ${forkBlock}, ${FORK}; live arbChainID ${live}`);
  const nonce0 = Number(await rpc('eth_getTransactionCount', [DEPLOYER, 'latest']));
  const realBal = await ethBal(DEPLOYER);
  ok('founder add-on deployer is fresh (nonce 0)', nonce0 === 0, `${DEPLOYER}: nonce ${nonce0}, balance ${realBal} wei (mainnet)`);

  const cfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/privacy.config.json'), 'utf8'));
  cfg.privacy.aspPostman = ASP.address;
  const cfgFile = path.join(WORK, 'privacy.config.json');
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));

  // ---------------------------------------------------------------- 2. plan (same tool as the founder's)
  const planFile = path.join(TMP, 'plan-privacy.json');
  log('plan.mjs --privacy against the fork…');
  let pr;
  for (let attempt = 1; ; attempt++) {
    pr = await run(process.execPath, ['script/deploy/plan.mjs', '--privacy', '--config', cfgFile, '--deployer', DEPLOYER, '--core-deployment', 'deployments/4663/omega.json', '--rpc', FORK, '--out', planFile], { cwd: CONTRACTS });
    // The public RPC behind the fork rate-limits (429): wait and make the plan again.
    if (pr.code === 0 || attempt >= 4 || !/429|403|Rate Limit|anvil exited|Fork Error|Just a moment/i.test(pr.out)) break;
    log(`plan.mjs hit the public RPC's rate limit; retrying in 60 s (attempt ${attempt + 1})`);
    await new Promise((r) => setTimeout(r, 60_000));
  }
  writeFileSync(path.join(TMP, 'plan.log'), pr.out);
  if (pr.code !== 0) throw new Error(`plan.mjs failed: ${pr.out.slice(-2000)}`);
  const plan = JSON.parse(readFileSync(planFile, 'utf8'));
  const steps = plan.phases.flatMap((p) => p.steps);
  ok('plan made (PLONK verifiers rebuilt from the public ptau, two runs, verification on the plan fork)', steps.length > 0 && plan.phases[0].verification.forkFailed === 0, `${steps.length} steps, ${plan.totals.gasUsedOnFork} gas on the plan fork, ${plan.phases[0].verification.forkPassed} checks, fingerprint ${plan.planHash}`);

  // ---------------------------------------------------------------- 3a. current app build, /admin/deploy
  const DIST1 = path.join(TMP, 'dist-current');
  log('building the current app…');
  execSync(`npx vite build --outDir ${DIST1} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore' });
  const web1 = await port();
  const preview1 = spawn('npx', ['vite', 'preview', '--port', String(web1), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST1, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore', detached: true });
  procs.push(preview1);
  const BASE1 = `http://127.0.0.1:${web1}`;
  await waitHttp(BASE1);
  const browser = await chromium.launch();
  // What the founder's deployer is funded with (docs/privacy/go-live.md: 0.005 ETH); the fork runs at mainnet-like gas
  // prices (base fee 0.02 gwei), so this proves the amount is enough. The page checks the balance before step 1.
  const funding = 5n * 10n ** 15n;
  await rpc('anvil_setBalance', [DEPLOYER, toHex(funding)]);
  {
    const { c, page, errors } = await context(browser, BASE1, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account: DEPLOYER } });
    await page.goto(`${BASE1}/fees`);
    await page.getByTestId('open-deploy-admin').click();
    await page.getByRole('heading', { level: 1, name: 'Deploy contracts' }).waitFor();
    await page.getByRole('button', { name: 'Connect wallet' }).first().click();
    await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
    await page.getByLabel('Connected wallet').waitFor();
    await page.getByTestId('plan-file').setInputFiles(planFile);
    for (const id of ['chain', 'account', 'nonce', 'balance']) await page.locator(`[data-testid=pre-${id}][data-ok=yes]`).waitFor({ timeout: 60_000 });
    await page.getByTestId('plan-fingerprint-input').fill(plan.planHash);
    await page.locator('[data-testid=pre-fingerprint][data-ok=yes]').waitFor({ timeout: 10_000 });
    await shot(page, 'golive-admin-deploy-ready-1440.png');
    const gasPrice = BigInt(await rpc('eth_gasPrice'));
    for (let i = 1; i <= steps.length; i++) {
      await page.locator('[data-testid=sign-step]:not([disabled])').waitFor({ timeout: 60_000 });
      await page.getByTestId('sign-step').click();
      await page.locator(`[data-testid=step-${i}][data-status=done], [data-testid=stop-reason]`).first().waitFor({ timeout: 120_000 });
      if (await page.getByTestId('stop-reason').count()) throw new Error(`stopped at step ${i}: ${await page.getByTestId('stop-reason').innerText()}`);
    }
    const sent = await page.evaluate(() => window.__sentTx);
    let total = 0n;
    for (const [k, tx] of sent.entries()) {
      const s = steps[k];
      const same = Number(tx.nonce) === s.nonce && tx.data === s.data && (s.to ? tx.to?.toLowerCase() === s.to.toLowerCase() : tx.to === undefined);
      gasRows.push({ step: s.index + 1, label: s.label, gasUsedOnPlanFork: s.gasUsedOnFork, exact: same });
      total += BigInt(s.gasUsedOnFork);
      if (!same) throw new Error(`step ${s.index + 1} not sent as planned`);
    }
    const nonce = Number(await rpc('eth_getTransactionCount', [DEPLOYER, 'latest']));
    const spent = funding - (await ethBal(DEPLOYER));
    summary.gas = { steps: gasRows, totalGas: total.toString(), forkGasPrice: gasPrice.toString(), spentOnForkWei: spent.toString() };
    ok(`all ${steps.length} steps signed on /admin/deploy from ${DEPLOYER}, sent exactly as planned`, sent.length === steps.length && nonce === steps.length, `nonce now ${nonce}; ${total} gas; ${spent} wei spent on the fork (gas price ${gasPrice} wei)`);
    const sec = page.getByTestId('verify-privacy');
    await sec.getByTestId('verify-run').click();
    const sum = sec.getByTestId('verify-summary');
    await sum.waitFor({ timeout: 300_000 });
    writeFileSync(path.join(TMP, 'verify-page.txt'), await sec.innerText());
    for (const ch of plan.phases[0].verification.checks)
      for (const r of ch.reads) {
        if (r.target !== 'external' || r.dynamic) continue;
        const got = await rpc('eth_call', [{ to: r.to, data: r.data, ...(r.from ? { from: r.from } : {}) }, 'latest']).then((o) => ({ ok: true, o }), () => ({ ok: false, o: '0x' }));
        if (got.ok !== r.expectOk || (r.expectOk && got.o.toLowerCase() !== r.expectOutput.toLowerCase())) console.log('CHANGED external read:', ch.label, r.to, r.data.slice(0, 10), 'plan', r.expectOutput.slice(0, 80), 'now', got.o.slice(0, 80));
      }
    ok('page verification (the plan’s recorded reads, re-read on chain)', (await sum.getAttribute('data-fails')) === '0', (await sum.innerText()).replace(/\s+/g, ' ').slice(0, 200));
    ok('the page names the add-on file privacy.json (never omega.json)', /deployments\/4663\/privacy\.json/.test(await page.getByTestId('deployments-name').innerText()), await page.getByTestId('deployments-name').innerText());
    const dep = JSON.parse(await page.getByTestId('deployments-json').inputValue());
    writeFileSync(path.join(WORK, 'privacy.json'), JSON.stringify(dep, null, 2) + '\n');
    writeFileSync(path.join(TMP, 'privacy.json'), JSON.stringify(dep, null, 2) + '\n');
    summary.deployments = dep.contracts;
    await shot(page, 'golive-admin-deploy-done-1440.png');
    await c.close();
    // acceptAdmin from the privacy admin, on the same page (a plain wallet account, not a Safe), in ANOTHER browser
    // profile (no local progress): funded with what go-live.md asks for (0.0005 ETH).
    await rpc('anvil_setBalance', [PRIVACY_ADMIN, toHex(5n * 10n ** 14n)]);
    const { c: c2, page: p2 } = await context(browser, BASE1, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account: PRIVACY_ADMIN } });
    await p2.goto(`${BASE1}/fees`);
    await p2.getByTestId('open-deploy-admin').click();
    await p2.getByRole('button', { name: 'Connect wallet' }).first().click();
    await p2.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
    await p2.getByLabel('Connected wallet').waitFor();
    await p2.getByTestId('plan-file').setInputFiles(planFile);
    await p2.getByTestId('safe-send').first().click();
    await p2.locator('[data-testid=safe-sent][data-status=done], [data-testid=safe-sent][data-status=failed]').first().waitFor({ timeout: 60_000 });
    const st = await p2.getByTestId('safe-sent').first().innerText();
    const reg = dep.contracts.privacyPoolRegistry;
    const admin = await call(reg, REGISTRY, 'admin');
    const pending = await call(reg, REGISTRY, 'pendingAdmin');
    const acc = await rpc('eth_getTransactionReceipt', [(st.match(/0x[0-9a-fA-F]{64}/) ?? [''])[0]]).catch(() => null);
    if (acc) gasRows.push({ step: 'acceptAdmin', label: 'acceptAdmin() from the privacy admin', gasUsed: Number(BigInt(acc.gasUsed)), effectiveGasPrice: Number(BigInt(acc.effectiveGasPrice)) });
    ok(`acceptAdmin sent from ${PRIVACY_ADMIN} on /admin/deploy`, admin.toLowerCase() === PRIVACY_ADMIN.toLowerCase() && pending === NATIVE && errors.length === 0, `${st.trim()}; registry admin ${admin}, pending ${pending}`);
    await c2.close();
  }

  // ---------------------------------------------------------------- 4. forge verify, gen-deployments, rebuild
  const vr = await run(path.join(FOUNDRY, 'forge'), ['script', 'script/deploy/VerifyOmegaPrivacy.s.sol', '--rpc-url', FORK], {
    cwd: CONTRACTS,
    env: { ...process.env, OMEGA_DEPLOY_CONFIG: `${WORK_REL}/privacy.config.json`, OMEGA_CORE_DEPLOYMENT: 'deployments/4663/omega.json', OMEGA_DEPLOYMENT: `${WORK_REL}/privacy.json`, FOUNDRY_BROADCAST: path.join(TMP, 'broadcast'), FOUNDRY_CACHE_PATH: path.join(TMP, 'forge-cache') },
  });
  writeFileSync(path.join(TMP, 'verify.log'), vr.out);
  const passed = vr.out.match(/checks passed\s+(\d+)/)?.[1];
  const failed = vr.out.match(/checks failed\s+(\d+)/)?.[1];
  ok('VerifyOmegaPrivacy against the deployments file from the page (after acceptAdmin)', vr.code === 0 && failed === '0', `${passed} PASS / ${failed} FAIL`);

  const gen = path.join(TMP, 'gen');
  rmSync(gen, { recursive: true, force: true });
  mkdirSync(gen, { recursive: true });
  for (const f of ['omega.json', 'swaprouter.json', 'relayfee.json', 'xchain.json']) if (existsSync(path.join(CONTRACTS, 'deployments/4663', f))) cpSync(path.join(CONTRACTS, 'deployments/4663', f), path.join(gen, f));
  cpSync(path.join(WORK, 'privacy.json'), path.join(gen, 'privacy.json'));
  const depTs = path.join(gen, 'deployments.4663.ts');
  const addonsTs = path.join(gen, 'addons.4663.ts');
  const g = spawnSync(process.execPath, [path.join(REPO, 'packages/chain/scripts/gen-deployments.mjs'), '--file', path.join(gen, 'omega.json'), '--out', depTs, '--addons-out', addonsTs], { encoding: 'utf8' });
  if (g.status !== 0) throw new Error(`gen-deployments failed: ${g.stderr}${g.stdout}`);
  writeFileSync(depTs, readFileSync(depTs, 'utf8').replace("from './deployPlan.ts'", `from '${DEPLOY_PLAN_TS}'`));
  ok('gen-deployments merges privacy.json with the core (and swap router) and flips the add-on flag', /privacy: true/.test(readFileSync(addonsTs, 'utf8')) && readFileSync(depTs, 'utf8').includes(getAddress(dep_(gen).privacyPoolRegistry)), readFileSync(addonsTs, 'utf8').match(/ADDONS_4663[^\n]*/)?.[0]);

  const keysDir = path.join(TMP, 'keys');
  rmSync(keysDir, { recursive: true, force: true });
  const kr = spawnSync(process.execPath, [path.join(ROOT, 'scripts/privacy-keys.mjs'), path.join(CONTRACTS, 'circuits/build'), '--out', keysDir, '--chain', '4663', '--json'], { encoding: 'utf8' });
  if (kr.status !== 0) throw new Error(`privacy-keys.mjs failed: ${kr.stderr || kr.stdout}`);
  const keysOut = JSON.parse(kr.stdout.trim().split('\n').pop());
  const DIST2 = path.join(TMP, 'dist-live');
  log('rebuilding the app with the merged deployments file and the pinned proving keys…');
  execSync(`npx vite build --mode forkdeployed --outDir ${DIST2} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, VITE_PRIVACY_TOOLS: 'on', OMEGA_E2E_DEPLOYMENTS_4663: depTs, OMEGA_E2E_ADDONS_4663: addonsTs, VITE_PRIVACY_KEYS_SHA256: keysOut.manifestSha256 } });
  cpSync(keysDir, path.join(DIST2, 'privacy/keys'), { recursive: true });
  try {
    process.kill(-preview1.pid, 'SIGTERM'); // the npx process group (vite preview of the current build)
  } catch {}
  rmSync(DIST1, { recursive: true, force: true });
  const web2 = await port();
  const pv2Out = [];
  const preview2 = spawn('npx', ['vite', 'preview', '--port', String(web2), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST2, '--bypass-lock'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  preview2.stdout.on('data', (d) => pv2Out.push(String(d)));
  preview2.stderr.on('data', (d) => pv2Out.push(String(d)));
  procs.push(preview2);
  const BASE = `http://127.0.0.1:${web2}`;
  await waitHttp(BASE, 240_000).catch((e) => {
    throw new Error(`${e.message}: ${pv2Out.join('').slice(-800)}`);
  });
  log(`live build served on ${BASE} (keys manifest ${keysOut.manifestSha256})`);

  // Shielded swaps need SwapRouter02 switched on in the core OmegaSwapFeeAdapter (public enableRouter after its ETA).
  {
    const adapter = C.swapFeeAdapter;
    let note = 'already enabled';
    if (!(await call(adapter, ADAPTER, 'routerEnabled', [SWAP_ROUTER02]))) {
      const eta = await call(adapter, ADAPTER, 'routerEta', [SWAP_ROUTER02]);
      const head = await rpc('eth_getBlockByNumber', ['latest', false]);
      if (eta > BigInt(head.timestamp)) {
        let slot = null;
        for (let b = 0; b <= 60 && !slot; b++) {
          const s = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getAddress(SWAP_ROUTER02), BigInt(b)]));
          if (BigInt(await rpc('eth_getStorageAt', [adapter, s, 'latest'])) === eta) slot = s;
        }
        await rpc('anvil_setStorageAt', [adapter, slot, pad(toHex(1n), { size: 32 })]);
      }
      await rpc('anvil_setBalance', [ANYONE, toHex(10n ** 17n)]);
      await send(ANYONE, adapter, encodeFunctionData({ abi: ADAPTER, functionName: 'enableRouter', args: [SWAP_ROUTER02] }));
      note = `mainnet ETA ${new Date(Number(eta) * 1000).toISOString()}${eta > BigInt(head.timestamp) ? ' not reached at the fork block: ETA set to 1 on the fork' : ' passed'}; enableRouter sent by an unrelated account`;
    }
    ok('SwapRouter02 enabled on the core OmegaSwapFeeAdapter (anyone may call enableRouter after the ETA)', await call(adapter, ADAPTER, 'routerEnabled', [SWAP_ROUTER02]), note);
  }

  // ---------------------------------------------------------------- 5. relayer
  const relPort = await port();
  const A = Object.fromEntries(Object.entries(dep_(gen)).map(([k, v]) => [k, v.toLowerCase()]));
  for (const p of ['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg']) ok(`${p} ASP postman = the operator address from the config`, (await call(A[p], POOL, 'ASP_POSTMAN')).toLowerCase() === ASP.address.toLowerCase(), A[p]);
  await rpc('anvil_setBalance', [SIGNER.address, toHex(10n ** 17n)]);
  await rpc('anvil_setBalance', [ASP.address, toHex(10n ** 17n)]);
  // The relayer talks to the fork through a small proxy that quotes Robinhood Chain's own fee answers (tip 0,
  // gas price ~0.0204 gwei) instead of anvil's default 1 gwei tip, so its spend limits are exercised at mainnet prices.
  const proxyPort = await port();
  const fix = (req, res) => (req.method === 'eth_maxPriorityFeePerGas' ? { jsonrpc: '2.0', id: req.id, result: '0x0' } : req.method === 'eth_gasPrice' ? { jsonrpc: '2.0', id: req.id, result: toHex(MAINNET_GAS_PRICE) } : res);
  const proxy = createHttpServer((rq, rs) => {
    let body = '';
    rq.on('data', (d) => (body += d));
    rq.on('end', async () => {
      try {
        const req = JSON.parse(body);
        const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const out = await r.json();
        const fixed = Array.isArray(req) ? out.map((x) => fix(req.find((q) => q.id === x.id) ?? {}, x)) : fix(req, out);
        rs.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(fixed));
      } catch (e) {
        rs.writeHead(502).end(String(e));
      }
    });
  });
  await new Promise((r) => proxy.listen(proxyPort, '127.0.0.1', r));
  proxy.unref();
  const relEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RELAYER_MODE: 'live',
    RELAYER_CHAIN_ID: '4663',
    RELAYER_RPC_URL: `http://127.0.0.1:${proxyPort}`,
    RELAYER_PORT: String(relPort),
    RELAYER_HOST: '127.0.0.1',
    RELAYER_DB_PATH: path.join(TMP, `relayer-${relPort}.sqlite`),
    RELAYER_SIGNER_KEY: keys.signer,
    RELAYER_PROCESSOR: SIGNER.address,
    RELAYER_FEE_RECIPIENT: SIGNER.address,
    RELAYER_MIN_FEES: '{"privacyPoolEth":"30000000000000","privacyPoolUsdg":"100000"}', // exactly as in go-live.md
    RELAYER_PUBLIC_JOBS: 'true',
    RELAYER_CLIENT_IP_HEADER: 'x-real-ip',
    RELAYER_ETH_USD_PRICE: '5000',
    RELAYER_DEPLOYMENT_FILE: path.join(WORK, 'privacy.json'),
    RELAYER_FEE_CONFIG: core.contracts.feeConfig,
    RELAYER_ASP: 'true',
    RELAYER_ASP_KEY: keys.asp,
    // Fast ASP for the rehearsal (production values in infra/railway/env/relayer.env.example: delay 300 s, 2 confirmations).
    RELAYER_ASP_DELAY_S: '0',
    RELAYER_ASP_CONFIRMATIONS: '0',
    RELAYER_ASP_PUBLISH_INTERVAL_S: '0',
    RELAYER_ASP_POLL_S: '1',
    RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN: '60',
    RELAYER_CORS_ORIGINS: 'https://app.omegavault.tech',
  };
  const relOut = [];
  const rel = spawn(process.execPath, [path.join(REPO, 'services/relayer/src/main.ts')], { cwd: path.join(REPO, 'services/relayer'), env: relEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const relLog = path.join(TMP, 'relayer.log');
  writeFileSync(relLog, '');
  rel.stdout.on('data', (d) => (relOut.push(String(d)), appendFileSync(relLog, String(d))));
  rel.stderr.on('data', (d) => (relOut.push(String(d)), appendFileSync(relLog, String(d))));
  procs.push(rel);
  const RELAYER = `http://127.0.0.1:${relPort}`;
  const health = await until(async () => {
    if (rel.exitCode !== null) throw new Error(`relayer exited: ${relOut.join('').slice(-1500)}`);
    const r = await fetch(`${RELAYER}/v1/health`).catch(() => null);
    return r?.ok ? r.json() : null;
  }, 120_000, 'relayer health').catch((e) => {
    throw new Error(`${e.message}\n${relOut.join('').slice(-1500)}`);
  });
  ok('relayer up in live mode from the page’s deployments file (throwaway signer + ASP keys)', health.mode === 'live' && Number(health.chainId) === 4663, JSON.stringify({ status: health.status, mode: health.mode, publicJobs: health.publicJobs, pools: health.pools ?? health.relayPools }).slice(0, 300));

  // ---------------------------------------------------------------- 6. the app, built-in wallet
  const { c, page, errors, relayCalls } = await context(browser, BASE, { relayer: RELAYER });
  await page.goto(`${BASE}/privacy`);
  const me = await createWallet(page);
  await rpc('anvil_setBalance', [me, toHex(2n * 10n ** 18n)]);
  const header = (await page.locator('main').first().innerText()).replace(/\s+/g, ' ');
  ok('privacy page says Live for privacy pools (no Coming soon for them)', /privacy pools work today/i.test(header), header.slice(0, 240));
  await shot(page, 'golive-privacy-live-1440.png');
  const startBlock = Number(await rpc('eth_blockNumber'));
  // notes file
  await page.getByTestId('notes-unlock').waitFor({ timeout: 60_000 });
  await page.getByTestId('notes-pass').fill(NOTES_PASS);
  await page.getByTestId('notes-pass2').fill(NOTES_PASS);
  await page.getByRole('button', { name: 'Create encrypted notes file' }).click();
  await page.getByTestId('notes-open').waitFor({ timeout: 90_000 });

  const deposit = async (poolLabel, amount) => {
    await selectOptionContaining(page, 'deposit-pool', poolLabel);
    await page.getByLabel(/^Deposit \(/).fill(amount);
    await page.getByTestId('deposit-review').click();
    await authorizeBuiltin(page);
    if (await page.getByTestId('deposit-approve').count()) {
      await page.getByTestId('deposit-deposit').waitFor({ timeout: 60_000 });
      await authorizeBuiltin(page);
    }
    await page.getByTestId('deposit-msg').getByText(/Deposited/).waitFor({ timeout: 120_000 });
  };
  const waitAsp = (pool, n) =>
    until(async () => {
      const j = await fetch(`${RELAYER}/v1/asp?pool=${pool}`).then((r) => r.json());
      const onchain = await call(pool, POOL, 'aspRoot');
      return j.labels?.length >= n && onchain !== 0n && BigInt(j.root) === onchain ? j : null;
    }, 120_000, `ASP root with ${n} labels for ${pool}`);
  const sinkE0 = await ethBal(C.privacyFeeSink);
  const fees = { depositEth: 0n, depositUsdg: 0n, depositQ: 0n, margin: 0n, surcharge: 0n };

  // deposit ETH
  await deposit('ETH privacy pool', '0.1');
  const dEv = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Deposited');
  fees.depositEth += feeOf(10n ** 17n, BPS.deposit);
  ok('deposit 0.1 ETH from the built-in wallet (wallet sheet), 0.25% pool fee', dEv && dEv.args.depositor.toLowerCase() === me && dEv.args.value === 10n ** 17n - fees.depositEth && (await call(A.privacyPoolEth, POOL, 'accruedFees')) === fees.depositEth, `note ${dEv?.args.value} wei, fee ${fees.depositEth} wei, leaf ${dEv?.args.leafIndex}`);
  const asp1 = await waitAsp(A.privacyPoolEth, 1);
  ok('ASP root published on chain by the operator key (relayer ASP)', true, `root ${asp1.root.slice(0, 18)}…, ${asp1.labels.length} label(s)`);

  // private withdrawal through the relayer
  await tab(page, 'Withdraw');
  await selectOptionContaining(page, 'note-pick', '0.09975 ETH', 'ETH privacy pool');
  await page.getByTestId('withdraw-to').fill(R1);
  await page.getByLabel('Amount (ETH)').fill('0.02');
  await page.getByTestId('withdraw-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
  ok('relayer offered by default', await page.getByTestId('relay-mode-relayer').isChecked(), '');
  const b0 = await ethBal(R1);
  let t1 = Date.now();
  await prove(page, 'relayer-request');
  const proveMs = Date.now() - t1;
  await submitRelayed(page);
  const w1 = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === R1);
  const got1 = (await ethBal(R1)) - b0;
  ok('private withdrawal 0.02 ETH through the relayer (proof in the browser)', w1 && w1.args.processor.toLowerCase() === SIGNER.address.toLowerCase() && got1 === 2n * 10n ** 16n - w1.args.relayFee, `processor ${w1?.args.processor}, relay fee ${w1?.args.relayFee} wei, recipient +${got1} wei, proof ${Math.round(proveMs / 1000)} s; relayer calls ${[...new Set(relayCalls)].join(', ')}`);
  await shot(page, 'golive-withdraw-relayer-1440.png');

  // private send to a receive code (own code), through the relayer
  await tab(page, 'Receive');
  await selectOptionContaining(page, 'receive-pool', 'ETH privacy pool');
  await page.getByTestId('receive-new').click();
  const code = (await page.getByTestId('receive-code-text').innerText()).trim();
  await tab(page, 'Send');
  await selectOptionContaining(page, 'note-pick', '0.07975 ETH');
  await page.getByTestId('send-to').fill(code);
  await page.getByLabel('Amount (ETH)').fill('0.03');
  await page.getByTestId('send-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
  let sink0 = await ethBal(C.privacyFeeSink);
  await prove(page, 'relayer-request');
  await submitRelayed(page);
  {
    const w = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === A.shieldedSendAdapter);
    const spent = w.args.withdrawnValue - w.args.relayFee;
    const margin = feeOf(spent, BPS.relayMargin);
    const sinkGot = (await ethBal(C.privacyFeeSink)) - sink0;
    fees.margin += margin;
    fees.depositEth += feeOf(spent - margin, BPS.deposit);
    await refreshNotes(page);
    await page.locator('[data-testid="note-unspent"]', { hasText: 'received' }).first().waitFor({ timeout: 60_000 });
    ok('private send 0.03 ETH to a receive code through the relayer; recipient finds the note', sinkGot === margin, `RELAY_MARGIN ${margin} wei at the privacy fee sink (exact), relay fee ${w.args.relayFee} wei, ${spent - margin} wei into the pool for the recipient`);
  }

  // shielded swap ETH → USDG pool
  await waitAsp(A.privacyPoolEth, 2);
  await tab(page, 'Swap');
  await selectOptionContaining(page, 'note-pick', '0.04975 ETH');
  await selectOptionContaining(page, 'swap-out', 'USDG privacy pool');
  await page.getByLabel('Amount from the note (ETH)').fill('0.01');
  await page.getByTestId('swap-price').click();
  await until(async () => (await page.getByTestId('swap-min').inputValue()) !== '', 60_000, 'price quote');
  await page.getByTestId('swap-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
  sink0 = await ethBal(C.privacyFeeSink);
  const coll0 = await tokBal(WETH, C.feeCollector);
  await prove(page, 'relayer-request');
  await submitRelayed(page);
  {
    const w = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === A.shieldedSwapAdapter);
    const sw = (await logsOf(A.shieldedSwapAdapter, startBlock)).find((e) => e.eventName === 'ShieldedSwap');
    const spent = w.args.withdrawnValue - w.args.relayFee;
    const surcharge = feeOf(spent, BPS.swapTotal - BPS.swapAdapter);
    const adapterFee = feeOf(spent - surcharge, BPS.swapAdapter);
    fees.surcharge += surcharge;
    fees.depositUsdg += feeOf(sw.args.amountOut, BPS.deposit);
    const sinkGot = (await ethBal(C.privacyFeeSink)) - sink0;
    const collGot = (await tokBal(WETH, C.feeCollector)) - coll0;
    ok('shielded swap 0.01 ETH → USDG pool through the relayer and the live Uniswap pool', sinkGot === surcharge && sw.args.feeAmount === adapterFee && collGot === adapterFee && sw.args.amountOut > 0n, `20 bps surcharge ${surcharge} wei → privacy sink, 30 bps ${adapterFee} wei WETH → FeeCollector, ${sw.args.amountOut} USDG units into the USDG pool`);
    await refreshNotes(page);
  }

  // private bridge-out. anvil (1.10, chain 4663) answers calls to ArbSys(0x64) itself with a PrecompileError and ignores
  // a stand-in, so the relayer's own simulation refuses the job on the fork. On Robinhood Chain ArbSys is ArbOS's
  // precompile (checked live above). The app's exact relayer request is therefore executed in Foundry's EVM on the
  // fork state (cast call --trace from the relayer's processor), where the stand-in records the call.
  await tab(page, 'Bridge out');
  await selectOptionContaining(page, 'note-pick', '0.03975 ETH');
  await page.getByLabel('Ethereum recipient').fill(L1R);
  await page.getByLabel('Amount (ETH)').fill('0.01');
  await page.getByTestId('tab-bridge').getByRole('button', { name: 'Build and review' }).click();
  await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
  await prove(page, 'relayer-request');
  {
    const text = await page.getByTestId('relayer-request-text').innerText();
    const body = JSON.parse(text.slice(text.indexOf('{')));
    const W = parseAbi(['function withdraw((address processor, address recipient, address feeRecipient, uint256 relayFee, bytes data) w, uint256[24] proof, uint256[6] pub)']);
    const data = encodeFunctionData({ abi: W, functionName: 'withdraw', args: [{ ...body.withdrawal, relayFee: BigInt(body.withdrawal.relayFee) }, body.proof.map(BigInt), body.publicSignals.map(BigInt)] });
    const tr = spawnSync(path.join(FOUNDRY, 'cast'), ['call', body.pool, data, '--from', body.withdrawal.processor, '--rpc-url', FORK, '--trace'], { encoding: 'utf8', timeout: 300_000 });
    const out = `${tr.stdout}${tr.stderr}`;
    writeFileSync(path.join(TMP, 'bridge-out-trace.txt'), out);
    const spent = 10n ** 16n - BigInt(body.withdrawal.relayFee);
    const margin = feeOf(spent, BPS.relayMargin);
    const marginOk = new RegExp(`${C.privacyFeeSink.slice(2)}::(fallback|receive)\\{value: ${margin}\\}`, 'i').test(out);
    const arbOk = new RegExp(`0x0{38}64::withdrawEth\\{value: ${spent - margin}\\}`, 'i').test(out);
    ok('private bridge-out 0.01 ETH: request built and proved in the app for the relayer; executed in Foundry’s EVM on the fork: RELAY_MARGIN to the privacy sink, the rest to ArbSys.withdrawEth for the L1 recipient', tr.status === 0 && marginOk && arbOk && new RegExp(L1R.slice(2), 'i').test(out) && body.withdrawal.processor.toLowerCase() === SIGNER.address.toLowerCase(), `margin ${margin} wei, withdrawEth{value: ${spent - margin}} to ${L1R}, relay fee ${body.withdrawal.relayFee} wei (trace in .tmp/golive/bridge-out-trace.txt)`);
  }

  // group (batch) swap: ShieldedBatchSwap swaps ERC-20 → ERC-20 only (native-ETH pools revert WrongAsset), and the
  // add-on has one token pool (USDG). The app must say so instead of offering a swap that cannot be made.
  await tab(page, 'Group swap');
  {
    const t = (await page.getByTestId('tab-batch').innerText()).replace(/\s+/g, ' ');
    ok('group swap: not offered on 4663 (needs two token pools; the add-on has one, USDG)', /one token pool/.test(t) && (await page.getByRole('button', { name: /^Join epoch/ }).count()) === 0, t.slice(0, 200));
  }

  // emergency exit (ragequit) of a fresh deposit
  await deposit('ETH privacy pool', '0.01');
  fees.depositEth += feeOf(10n ** 16n, BPS.deposit);
  await tab(page, 'Emergency exit');
  const row = page.locator('.om-row', { hasText: '0.009975 ETH' }).filter({ hasText: /ragequit|exit/i }).first();
  await row.getByRole('button', { name: 'Exit to my address' }).click();
  await authorizeBuiltin(page);
  await page.getByTestId('exit-msg').waitFor({ timeout: 300_000 });
  {
    const rq = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Ragequit');
    ok('emergency exit (ragequit) from the built-in wallet: full note back to the depositor', rq && rq.args.depositor.toLowerCase() === me && rq.args.value === 9_975_000_000_000_000n, `${rq?.args.value} wei back; ${(await page.getByTestId('exit-msg').innerText()).replace(/\s+/g, ' ').slice(0, 160)}`);
  }

  // Quantum pool: deposit → withdrawal from the wallet (PLONK + ML-DSA-65) → exit
  await tab(page, 'Withdraw');
  await deposit('Quantum', '0.01');
  fees.depositQ += feeOf(10n ** 16n, BPS.deposit);
  await waitAsp(A.quantumPoolEth, 1);
  await selectOptionContaining(page, 'note-pick', '0.009975 ETH', 'Quantum');
  await page.getByTestId('withdraw-to').fill(R3);
  await page.getByLabel('Amount (ETH)').fill('0.004');
  await page.getByTestId('withdraw-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
  ok('quantum: sent from the wallet (relayer not offered)', (await page.getByTestId('relay-mode-self').isChecked()) && (await page.getByTestId('relay-mode-relayer').isDisabled()), '');
  const b3 = await ethBal(R3);
  t1 = Date.now();
  await prove(page, 'selfrelay-request');
  await authorizeBuiltin(page);
  const wq = await until(async () => (await logsOf(A.quantumPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === R3), 120_000, 'quantum withdrawal');
  ok('Quantum pool withdrawal 0.004 ETH from the built-in wallet (PLONK + one-time ML-DSA-65 key verified on chain)', wq.args.processor.toLowerCase() === me && (await ethBal(R3)) - b3 === 4n * 10n ** 15n, `${Math.round((Date.now() - t1) / 1000)} s incl. proof; change note at leaf ${wq.args.leafIndex}`);
  await deposit('Quantum', '0.002');
  fees.depositQ += feeOf(2n * 10n ** 15n, BPS.deposit);
  await tab(page, 'Emergency exit');
  await page.locator('.om-row', { hasText: '0.001995 ETH' }).first().getByRole('button', { name: 'Exit to my address' }).click();
  await authorizeBuiltin(page);
  await page.getByTestId('exit-msg').waitFor({ timeout: 300_000 });
  {
    const rq = (await logsOf(A.quantumPoolEth, startBlock)).find((e) => e.eventName === 'Ragequit');
    ok('Quantum pool exit (ragequit, ML-DSA signed) from the built-in wallet', rq && rq.args.value === 1_995_000_000_000_000n, `${rq?.args.value} wei back`);
  }
  await shot(page, 'golive-quantum-exit-1440.png');

  // fees → FeeCollector
  for (const p of [A.privacyPoolEth, A.quantumPoolEth, A.privacyPoolUsdg]) await send(ANYONE, p, encodeFunctionData({ abi: POOL, functionName: 'flushFees' }));
  const collE0 = await ethBal(C.feeCollector);
  const collU0 = await tokBal(USDG, C.feeCollector);
  const sinkBeforeFlush = await ethBal(C.privacyFeeSink);
  await send(ANYONE, C.privacyFeeSink, encodeFunctionData({ abi: SINK, functionName: 'flush', args: [NATIVE] }));
  await send(ANYONE, C.privacyFeeSink, encodeFunctionData({ abi: SINK, functionName: 'flush', args: [USDG] }));
  const collE = (await ethBal(C.feeCollector)) - collE0;
  const collU = (await tokBal(USDG, C.feeCollector)) - collU0;
  const wantE = fees.depositEth + fees.depositQ + fees.margin + fees.surcharge + sinkE0;
  ok('every privacy fee reaches the FeeCollector exactly', collE === wantE && collE === sinkBeforeFlush && collU >= fees.depositUsdg, `ETH +${collE} wei (deposits ${fees.depositEth + fees.depositQ}, relay margins ${fees.margin}, swap surcharge ${fees.surcharge}, sink held ${sinkE0} before); USDG +${collU} (≥ deposit fee ${fees.depositUsdg})`);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await c.close();
  await browser.close();
} catch (e) {
  console.error('ERROR', e);
  results.push({ name: 'run', ok: false, note: String(e?.stack ?? e).slice(0, 1500) });
} finally {
  const failed = results.filter((r) => !r.ok);
  summary.results = results;
  writeFileSync(path.join(TMP, 'privacy-golive.json'), JSON.stringify(summary, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  if (!keep) rmSync(WORK, { recursive: true, force: true });
  stop();
  process.exit(failed.length ? 1 : 0);
}

function dep_(dir) {
  return JSON.parse(readFileSync(path.join(dir, 'privacy.json'), 'utf8')).contracts;
}
