// Privacy pools on Base (8453), end to end on a LOCAL anvil fork of Base holding the REAL deployed Base pools
// (contracts/deployments/8453/privacy.json, merged in packages/chain/src/deployments.8453.ts).
// Standalone: node apps/web/e2e/base-privacy-fork.mjs [--shots] [--keep]
// LOCAL ONLY: nothing is sent to a real network; every key below is generated here for this run and thrown away.
//
//  1. Fresh fork of Base (anvil --fork-url <Base RPC> --auto-impersonate; OMEGA_E2E_BASE_FORK_URL overrides the source,
//     default https://mainnet.base.org). The fork runs at Base-like gas prices (base fee 0.006 gwei). The app and the
//     ASP read the pools' logs from the deploy block on, which the fork fetches from its source: when the public
//     endpoint refuses eth_getLogs ("request limit reached", seen on 2026-12-21), fork from a log-capable Base RPC, e.g.
//     OMEGA_E2E_BASE_FORK_URL=https://base-rpc.publicnode.com.
//  2. The pools' ASP postman is the founder's privacy operator (0x8768…49Cc), an immutable in each pool's runtime code;
//     its key exists only with the founder. On the LOCAL fork only, that address is replaced in the four pools' runtime
//     code by a throwaway postman key's address (nothing else in the code changes), so the local ASP can publish roots.
//  3. The relayer (services/relayer, live mode, chain 8453, public jobs, ASP on) starts with throwaway signer and
//     postman keys, the REAL Base deployments file and the Base settings of infra/railway/env/relayer-base.env.example.
//  4. The privacy tools page is hidden in production web builds (owner 2026-12-17, apps/web/src/app/pageFlags.ts); this
//     non-production build opens it with VITE_PRIVACY_TOOLS=on. Otherwise the app is built as production will be once
//     the Base relayer is configured (`--mode forkdeployed` with the real
//     Base deployments file, VITE_PRIVACY_RELAYER_URL_8453=https://relay-base.omegavault.tech answered by the LOCAL
//     relayer, VITE_PRIVACY_KEYS_SHA256_8453 = the committed manifest.8453.json): proofs are real PLONK proofs made in
//     the browser from the committed proving keys.
//  5. Headless Chromium, a synthetic wallet that starts on Robinhood Chain and is asked to switch to Base: Privacy →
//     Base → deposit ETH and USDC (0.25% pool fee) → ASP roots published → private withdrawals (ETH and USDC) through
//     the relayer to fresh addresses → private send to a receive code → shielded swap shown as "opens on <date>" (router
//     read on chain) → emergency exit (ragequit) → Quantum pool deposit and withdrawal from the wallet (PLONK +
//     ML-DSA-65). Then the pools' fees are flushed: the real Base privacy fee sink must get exactly the expected fees,
//     and every transaction on the fork must use less than 16,777,216 gas (Base's per-transaction limit).
import { spawn, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mockWalletScript } from './mocks.mjs';
import { RH_RPC, serve } from './multichain.mjs';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const TMP = path.join(ROOT, 'e2e/.tmp/base-privacy');
const SHOTS = path.join(ROOT, 'shots');
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const BASE_RPC = 'https://mainnet.base.org'; // what the app reads; answered by the local fork
const FORK_SOURCE = process.env.OMEGA_E2E_BASE_FORK_URL || BASE_RPC;
const RELAY_ORIGIN = 'https://relay-base.omegavault.tech';
const shots = process.argv.includes('--shots');
const keep = process.argv.includes('--keep');

const keys = { asp: generatePrivateKey(), signer: generatePrivateKey() };
const ASP = privateKeyToAccount(keys.asp);
const SIGNER = privateKeyToAccount(keys.signer);
const USER = '0x000000000000000000000000000000000000e8b1'; // synthetic wallet (no key; auto-impersonated on the fork)
const R1 = '0x000000000000000000000000000000000000e8b2'; // fresh recipients (no key)
const R2 = '0x000000000000000000000000000000000000e8b3';
const R3 = '0x000000000000000000000000000000000000e8b4';
const ANYONE = '0x000000000000000000000000000000000000e8ee';
const NATIVE = '0x0000000000000000000000000000000000000000';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SWAP_ROUTER02 = '0x2626664c2603336e57b271c5c0b26f421741e481';
const FOUNDER_POSTMAN = '0x8768ca6621c2b196017722e570f5e6fd1b6249cc';
const GAS_CAP = 16_777_216n;
/** Base eth_gasPrice on 2026-12-21 (0.006 gwei). */
const BASE_GAS_PRICE = 6_000_000n;
const BPS = { deposit: 25n, relayMargin: 10n };
const feeOf = (v, bps) => (v * bps) / 10_000n;

const dep = JSON.parse(readFileSync(path.join(REPO, 'contracts/deployments/8453/privacy.json'), 'utf8'));
const core = JSON.parse(readFileSync(path.join(REPO, 'contracts/deployments/8453/omega.json'), 'utf8'));
const A = Object.fromEntries(Object.entries(dep.contracts).map(([k, v]) => [k, String(v).toLowerCase()]));
const C = Object.fromEntries(Object.entries(core.contracts).map(([k, v]) => [k, String(v).toLowerCase()]));
const POOLS = ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'];

const results = [];
const procs = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${Math.round((Date.now() - t0) / 1000)} s]`, ...a);
const ok = (name, cond, note) => {
  results.push({ name, ok: !!cond, note });
  console.log(cond ? 'PASS' : 'FAIL', name, note ?? '');
  if (!cond) throw new Error(`${name}: ${note}`);
};
const stop = () =>
  procs.forEach((p) => {
    try {
      if (p.group) process.kill(-p.pid, 'SIGTERM');
      else p.kill('SIGTERM');
    } catch {}
  });
process.on('exit', stop);
process.on('SIGINT', () => (stop(), process.exit(130)));
process.on('SIGTERM', () => (stop(), process.exit(143)));

const BANNED_PORTS = new Set([3150, 3200, 3500, 3600, 3700]);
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
async function port() {
  for (;;) {
    const p = await freePort();
    if (!BANNED_PORTS.has(p)) return p;
  }
}

let FORK = '';
async function rpc(method, params = [], url = FORK) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(300_000) });
    const j = await r.json();
    if (j.error) {
      if (i < 12 && /429|403|rate limit|request limit|too many/i.test(j.error.message)) {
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
  'function depositFeeBps() view returns (uint256)',
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'event Ragequit(address indexed depositor, uint256 label, uint256 commitment, uint256 value, uint256 nullifierHash)',
]);
const ADAPTER = parseAbi(['function routerEta(address) view returns (uint64)', 'function routerEnabled(address) view returns (bool)']);

let FORK_BLOCK = 0;
/** Logs since `fromBlock`, local blocks only (blocks up to the fork block would be fetched from the fork source). */
async function logsOf(address, fromBlock) {
  const ls = await rpc('eth_getLogs', [{ address, fromBlock: toHex(Math.max(fromBlock, FORK_BLOCK + 1)), toBlock: 'latest' }]);
  return ls.flatMap((l) => {
    try {
      return [{ ...decodeEventLog({ abi: POOL, data: l.data, topics: l.topics }), tx: l.transactionHash }];
    } catch {
      return [];
    }
  });
}

// ------------------------------------------------------------------------------------------------ browser helpers
async function context(browser, base, relayer) {
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  // The synthetic wallet starts on Robinhood Chain; the app must ask it to switch to Base. It forwards only to the fork.
  await c.addInitScript({ content: mockWalletScript({ mode: 'rpc', rpcChainId: '0x2105', chainId: '0x1237', account: USER }) });
  await c.exposeFunction('__e2eRpc', async (method, params) => {
    if (method === 'eth_gasPrice') return { jsonrpc: '2.0', id: 1, result: toHex(BASE_GAS_PRICE) };
    if (method === 'eth_sendTransaction' && params?.[0] && !params[0].gasPrice && !params[0].maxFeePerGas) params = [{ ...params[0], gasPrice: toHex(BASE_GAS_PRICE) }, ...params.slice(1)];
    const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return r.json();
  });
  const state = { calls: [], sends: [], baseDown: false, balances: { 4663: {} } };
  await serve(c, RH_RPC, 4663, state); // Robinhood Chain: a synthetic fixture (nothing is sent there)
  const relayCalls = [];
  await c.route('**/*', async (route) => {
    const req = route.request();
    const u = req.url();
    if (u.startsWith(base) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (u.startsWith(RH_RPC)) return route.fallback();
    const cors = { 'access-control-allow-origin': base, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, idempotency-key', vary: 'Origin' };
    if (u.startsWith(BASE_RPC)) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'access-control-allow-origin': '*' } });
      const body = req.postData() ?? '';
      if (/eth_sendRawTransaction|eth_sendTransaction/.test(body)) return route.abort();
      try {
        const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(300_000) });
        return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
      } catch {
        return route.abort().catch(() => undefined);
      }
    }
    // The Base relayer origin the build is configured with is answered by the LOCAL relayer service.
    if (u.startsWith(RELAY_ORIGIN)) {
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
  return { c, page, errors, relayCalls, state };
}

async function shot(page, name) {
  if (!shots) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

/** Review → (switch the wallet to Base when asked) → live ack → Authorize; the mock wallet sends to the fork. */
async function authorize(page) {
  await page.getByTestId('tx-flow').last().waitFor({ timeout: 120_000 });
  const sw = page.getByTestId('switch-network');
  if (await sw.count()) {
    await sw.last().click();
    await until(async () => (await page.getByTestId('switch-network').count()) === 0, 30_000, 'wallet on Base');
  }
  const ack = page.getByTestId('live-ack');
  if (await ack.count()) await ack.last().check();
  const auth = page.getByRole('button', { name: 'Authorize' }).last();
  await until(async () => !(await auth.isDisabled()), 60_000, `Authorize enabled (${(await page.getByTestId('tx-flow').last().innerText()).replace(/\s+/g, ' ').slice(0, 400)})`);
  await auth.click();
}
async function selectOptionContaining(page, testid, ...parts) {
  const sel = page.getByTestId(testid);
  await until(async () => (await sel.locator('option').allInnerTexts()).some((t) => parts.every((p) => t.includes(p))), 90_000, `option ${parts.join(' + ')} in ${testid}`);
  const opts = await sel.locator('option').evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent ?? '' })));
  await sel.selectOption(opts.find((o) => parts.every((p) => o.t.includes(p))).v);
}
const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();
async function prove(page, testid) {
  await page.getByTestId('action-ack').check();
  const self = page.getByTestId('selfrelay-ack');
  if (await self.count()) await self.check();
  await page.getByTestId('action-prove').click();
  await page.getByTestId(testid).or(page.getByTestId('action-error')).first().waitFor({ timeout: 600_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(`action error: ${await page.getByTestId('action-error').innerText()}`);
}
async function submitRelayed(page) {
  await page.getByTestId('action-submit').click();
  await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 180_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(await page.getByTestId('action-error').innerText());
}
async function refreshNotes(page) {
  await page.getByTestId('notes-refresh').click();
  await page.getByTestId('notes-incoming').getByText(/updated/).waitFor({ timeout: 120_000 });
}

// ------------------------------------------------------------------------------------------------ main
mkdirSync(TMP, { recursive: true });
const summary = { at: new Date().toISOString(), forkSource: FORK_SOURCE.replace(/\/v2\/.*/, '/v2/…') };
try {
  // ---------------------------------------------------------------- 1. fork
  const forkPort = await port();
  FORK = `http://127.0.0.1:${forkPort}`;
  for (let attempt = 1; ; attempt++) {
    const anvil = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', FORK_SOURCE, ...forkBlockArgs(8453, FORK_SOURCE), '--chain-id', '8453', '--port', String(forkPort), '--host', '127.0.0.1', '--auto-impersonate', '--no-rate-limit', '--base-fee', String(BASE_GAS_PRICE), '--gas-price', String(BASE_GAS_PRICE), '--silent'], { stdio: 'ignore' });
    procs.push(anvil);
    let up = false;
    for (let i = 0; i < 240 && anvil.exitCode === null && !up; i++) {
      try {
        await rpc('eth_chainId');
        up = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (up) break;
    if (attempt >= 4) throw new Error('anvil could not fork Base');
    await new Promise((r) => setTimeout(r, 20_000));
  }
  if (Number(await rpc('eth_chainId')) !== 8453 || !/^anvil/i.test(await rpc('web3_clientVersion'))) throw new Error('not a local anvil fork of Base');
  const forkBlock = Number(await rpc('eth_blockNumber'));
  FORK_BLOCK = forkBlock;
  for (const k of [...POOLS, 'privacyPoolRegistry', 'shieldedSendAdapter', 'shieldedSwapAdapter']) if ((await rpc('eth_getCode', [A[k], 'latest'])).length <= 2) throw new Error(`real Base ${k} has no code on the fork`);
  ok('fork of Base with the real deployed privacy pools', true, `block ${forkBlock}, ${FORK}`);

  // ---------------------------------------------------------------- 2. postman stand-in (fork only)
  const forkPostman = ASP.address.toLowerCase().slice(2);
  for (const k of POOLS) {
    const was = (await call(A[k], POOL, 'ASP_POSTMAN')).toLowerCase();
    if (was !== FOUNDER_POSTMAN) throw new Error(`${k}: ASP_POSTMAN ${was}, expected the founder's privacy operator`);
    const code = (await rpc('eth_getCode', [A[k], 'latest'])).toLowerCase();
    const n = code.split(FOUNDER_POSTMAN.slice(2)).length - 1;
    await rpc('anvil_setCode', [A[k], code.split(FOUNDER_POSTMAN.slice(2)).join(forkPostman)]);
    const now = (await call(A[k], POOL, 'ASP_POSTMAN')).toLowerCase();
    ok(`${k}: postman immutable swapped on the fork for a throwaway key (${n} occurrence${n === 1 ? '' : 's'} in the runtime code)`, now === ASP.address.toLowerCase() && n >= 1, `${A[k]}: ${FOUNDER_POSTMAN} → ${now}`);
  }

  // ---------------------------------------------------------------- 3. relayer + ASP
  await rpc('anvil_setBalance', [SIGNER.address, toHex(10n ** 17n)]);
  await rpc('anvil_setBalance', [ASP.address, toHex(10n ** 17n)]);
  await rpc('anvil_setBalance', [USER, toHex(2n * 10n ** 18n)]);
  await rpc('anvil_setBalance', [ANYONE, toHex(10n ** 17n)]);
  // 100 USDC for the synthetic user (FiatToken v2.2 balances: mapping slot 9).
  await rpc('anvil_setStorageAt', [USDC, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 9n])), toHex(100_000_000n, { size: 32 })]);
  ok('synthetic user funded on the fork (2 ETH, 100 USDC)', (await tokBal(USDC, USER)) === 100_000_000n, USER);
  // The relayer talks to the fork through a proxy that answers Base's fee questions (tip 0, 0.006 gwei).
  const proxyPort = await port();
  const fix = (req, res) => (req.method === 'eth_maxPriorityFeePerGas' ? { jsonrpc: '2.0', id: req.id, result: '0x0' } : req.method === 'eth_gasPrice' ? { jsonrpc: '2.0', id: req.id, result: toHex(BASE_GAS_PRICE) } : res);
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
  const relPort = await port();
  // The Base settings of infra/railway/env/relayer-base.env.example, with a fast ASP for the test (production: delay
  // 300 s, 5 confirmations).
  const example = Object.fromEntries(readFileSync(path.join(REPO, 'infra/railway/env/relayer-base.env.example'), 'utf8').split('\n').filter((l) => /^RELAYER_[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const relEnv = {
    ...Object.fromEntries(Object.entries(example).filter(([, v]) => v !== '')),
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RELAYER_RPC_URL: `http://127.0.0.1:${proxyPort}`,
    RELAYER_PORT: String(relPort),
    RELAYER_HOST: '127.0.0.1',
    RELAYER_DB_PATH: path.join(TMP, `relayer-${relPort}.sqlite`),
    RELAYER_SIGNER_KEY: keys.signer,
    RELAYER_PROCESSOR: SIGNER.address,
    RELAYER_FEE_RECIPIENT: SIGNER.address,
    RELAYER_DEPLOYMENT_FILE: path.join(REPO, 'contracts/deployments/8453/privacy.json'),
    RELAYER_ASP_KEY: keys.asp,
    RELAYER_ASP_DELAY_S: '0',
    RELAYER_ASP_CONFIRMATIONS: '0',
    RELAYER_ASP_PUBLISH_INTERVAL_S: '0',
    RELAYER_ASP_POLL_S: '1',
    RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN: '60',
  };
  ok('relayer settings from relayer-base.env.example', relEnv.RELAYER_CHAIN_ID === '8453' && relEnv.RELAYER_MAX_GAS_PER_TX === '12000000' && relEnv.RELAYER_FEE_CONFIG.toLowerCase() === C.feeConfig, `chain ${relEnv.RELAYER_CHAIN_ID}, max gas/tx ${relEnv.RELAYER_MAX_GAS_PER_TX}, fees ${relEnv.RELAYER_MIN_FEES}, fee config ${relEnv.RELAYER_FEE_CONFIG}`);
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
  }, 180_000, 'relayer health').catch((e) => {
    throw new Error(`${e.message}\n${relOut.join('').slice(-1500)}`);
  });
  ok('relayer up in live mode for chain 8453 from the real Base deployments file', health.mode === 'live' && Number(health.chainId) === 8453, JSON.stringify(health).slice(0, 400));

  // ---------------------------------------------------------------- 4. the app
  const manifestSha = createHash('sha256').update(readFileSync(path.join(ROOT, 'public/privacy/keys/manifest.8453.json'))).digest('hex');
  const DIST = path.join(TMP, 'dist');
  log('building the app (Base deployments, Base relayer configured, Base proving keys pinned)…');
  execSync(`npx vite build --mode forkdeployed --outDir ${DIST} --emptyOutDir`, {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, VITE_PRIVACY_TOOLS: 'on', OMEGA_E2E_DEPLOYMENTS_8453: path.join(REPO, 'packages/chain/src/deployments.8453.ts'), VITE_PRIVACY_RELAYER_URL_8453: RELAY_ORIGIN, VITE_PRIVACY_KEYS_SHA256_8453: manifestSha },
  });
  const web = await port();
  const preview = spawn('npx', ['vite', 'preview', '--port', String(web), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore', detached: true });
  preview.group = true;
  procs.push(preview);
  const BASE = `http://127.0.0.1:${web}`;
  await waitHttp(BASE, 240_000);
  log(`app on ${BASE} (Base keys manifest ${manifestSha.slice(0, 16)}…)`);

  const browser = await chromium.launch();
  const { c, page, errors, relayCalls, state } = await context(browser, BASE, RELAYER);
  await page.goto(`${BASE}/privacy`);
  await page.getByRole('button', { name: 'Connect wallet' }).first().click();
  await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
  await page.getByLabel('Connected wallet').waitFor();
  await page.getByRole('group', { name: 'Network for privacy' }).getByRole('button', { name: 'Base' }).click();
  await page.getByTestId('privacy-base').waitFor({ timeout: 120_000 });
  const startBlock = Number(await rpc('eth_blockNumber'));
  await page.getByTestId('notes-unlock').waitFor({ timeout: 120_000 });
  await page.getByTestId('notes-pass').fill('e2e only: notes passphrase');
  await page.getByTestId('notes-pass2').fill('e2e only: notes passphrase');
  await page.getByRole('button', { name: 'Create encrypted notes file' }).click();
  await page.getByTestId('notes-open').waitFor({ timeout: 120_000 });
  ok('Privacy → Base shows the Base pools and the notes file', /ETH and USDC/.test(await page.getByTestId('privacy-base').innerText()), '');
  await shot(page, 'base-privacy-1440.png');

  const deposit = async (poolLabel, amount) => {
    await selectOptionContaining(page, 'deposit-pool', poolLabel);
    await page.getByLabel(/^Deposit \(/).fill(amount);
    await page.getByTestId('deposit-review').click();
    await authorize(page);
    if (await page.getByTestId('deposit-approve').count()) {
      await page.getByTestId('deposit-deposit').waitFor({ timeout: 120_000 });
      await authorize(page);
    }
    await page.getByTestId('deposit-msg').getByText(/Deposited/).waitFor({ timeout: 180_000 });
  };
  const waitAsp = (pool, n) =>
    until(async () => {
      const j = await fetch(`${RELAYER}/v1/asp?pool=${pool}`).then((r) => r.json());
      const onchain = await call(pool, POOL, 'aspRoot');
      return j.labels?.length >= n && onchain !== 0n && BigInt(j.root) === onchain ? j : null;
    }, 180_000, `ASP root with ${n} labels for ${pool}`);
  const sinkE0 = await ethBal(C.privacyFeeSink);
  const sinkU0 = await tokBal(USDC, C.privacyFeeSink);
  const fees = { eth: 0n, usdc: 0n, margin: 0n };

  // deposit ETH (the first write asks the wallet to switch from Robinhood Chain to Base)
  await deposit('ETH privacy pool', '0.1');
  const switches = await page.evaluate(() => window.__chainSwitches);
  const dEth = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Deposited');
  fees.eth += feeOf(10n ** 17n, BPS.deposit);
  ok('deposit 0.1 ETH on Base after the wallet switched to Base; 0.25% pool fee', switches.includes('0x2105') && dEth?.args.depositor.toLowerCase() === USER && dEth.args.value === 10n ** 17n - fees.eth && (await call(A.privacyPoolEth, POOL, 'accruedFees')) === fees.eth, `wallet switches ${JSON.stringify(switches)}, note ${dEth?.args.value} wei, fee ${fees.eth} wei`);

  // deposit USDC (exact approval, then the deposit)
  const u0 = await tokBal(USDC, USER);
  await deposit('USDC privacy pool', '10');
  const dUsdc = (await logsOf(A.privacyPoolUsdc, startBlock)).find((e) => e.eventName === 'Deposited');
  fees.usdc += feeOf(10_000_000n, BPS.deposit);
  ok('deposit 10 USDC on Base (approve + deposit); 0.25% pool fee', dUsdc?.args.value === 10_000_000n - fees.usdc && u0 - (await tokBal(USDC, USER)) === 10_000_000n && (await call(A.privacyPoolUsdc, POOL, 'accruedFees')) === fees.usdc, `note ${dUsdc?.args.value} units, fee ${fees.usdc} units`);

  const aspE = await waitAsp(A.privacyPoolEth, 1);
  const aspU = await waitAsp(A.privacyPoolUsdc, 1);
  ok('the local ASP approved both deposits and published the roots on chain (postman key)', true, `ETH root ${aspE.root.slice(0, 14)}…, USDC root ${aspU.root.slice(0, 14)}…`);

  // private withdrawal ETH through the relayer, to a fresh address
  await tab(page, 'Withdraw');
  await selectOptionContaining(page, 'note-pick', '0.09975 ETH', 'ETH privacy pool');
  await page.getByTestId('withdraw-to').fill(R1);
  await page.getByLabel('Amount (ETH)').fill('0.02');
  await page.getByTestId('withdraw-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 120_000 });
  ok('relayer offered by default on Base', await page.getByTestId('relay-mode-relayer').isChecked(), '');
  const b1 = await ethBal(R1);
  let t1 = Date.now();
  await prove(page, 'relayer-request');
  const proveMs = Date.now() - t1;
  await submitRelayed(page);
  const w1 = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === R1);
  const got1 = (await ethBal(R1)) - b1;
  ok('private withdrawal 0.02 ETH through the Base relayer to a fresh address (PLONK proof in the browser)', w1 && w1.args.processor.toLowerCase() === SIGNER.address.toLowerCase() && got1 === 2n * 10n ** 16n - w1.args.relayFee, `relay fee ${w1?.args.relayFee} wei, recipient +${got1} wei, proof ${Math.round(proveMs / 1000)} s`);
  await shot(page, 'base-privacy-withdraw-1440.png');

  // private withdrawal USDC through the relayer (a fresh withdraw form)
  await tab(page, 'Receive');
  await tab(page, 'Withdraw');
  await selectOptionContaining(page, 'note-pick', '9.975 USDC');
  await page.getByTestId('withdraw-to').fill(R2);
  await page.getByLabel('Amount (USDC)').fill('5');
  await page.getByTestId('withdraw-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 120_000 });
  const ub2 = await tokBal(USDC, R2);
  await prove(page, 'relayer-request');
  await submitRelayed(page);
  const w2 = (await logsOf(A.privacyPoolUsdc, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === R2);
  const got2 = (await tokBal(USDC, R2)) - ub2;
  ok('private withdrawal 5 USDC through the Base relayer (USD fee asset from the privacyPoolUsdc key)', w2 && got2 === 5_000_000n - w2.args.relayFee && w2.args.relayFee >= 100_000n, `relay fee ${w2?.args.relayFee} units (floor 0.10 USDC), recipient +${got2} units`);

  // private send to a receive code (own code), through the relayer
  await waitAsp(A.privacyPoolEth, 1);
  await tab(page, 'Receive');
  await selectOptionContaining(page, 'receive-pool', 'ETH privacy pool');
  await page.getByTestId('receive-new').click();
  const code = (await page.getByTestId('receive-code-text').innerText()).trim();
  await tab(page, 'Send');
  await selectOptionContaining(page, 'note-pick', '0.07975 ETH');
  await page.getByTestId('send-to').fill(code);
  await page.getByLabel('Amount (ETH)').fill('0.03');
  await page.getByTestId('send-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 120_000 });
  const sinkBeforeSend = await ethBal(C.privacyFeeSink);
  await prove(page, 'relayer-request');
  await submitRelayed(page);
  {
    const w = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === A.shieldedSendAdapter);
    const spent = w.args.withdrawnValue - w.args.relayFee;
    const margin = feeOf(spent, BPS.relayMargin);
    const sinkGot = (await ethBal(C.privacyFeeSink)) - sinkBeforeSend;
    fees.margin += margin;
    fees.eth += feeOf(spent - margin, BPS.deposit);
    await refreshNotes(page);
    await page.locator('[data-testid="note-unspent"]', { hasText: 'received' }).first().waitFor({ timeout: 120_000 });
    ok('private send 0.03 ETH to a receive code through the Base relayer; the recipient finds the note', sinkGot === margin, `RELAY_MARGIN ${margin} wei straight to the Base privacy fee sink (exact), relay fee ${w.args.relayFee} wei, ${spent - margin} wei into the pool`);
  }

  // shielded swap: the Base router is proposed, not on; the app reads its opening time on chain
  {
    const on = await call(C.swapFeeAdapter, ADAPTER, 'routerEnabled', [SWAP_ROUTER02]);
    const eta = Number(await call(C.swapFeeAdapter, ADAPTER, 'routerEta', [SWAP_ROUTER02]));
    await tab(page, 'Swap');
    const t = (await page.getByTestId('router-off').innerText({ timeout: 60_000 })).replace(/\s+/g, ' ');
    const d = new Date(eta * 1000);
    const day = `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    ok('shielded swap on Base shown as "opens on <date>" while the router is off (read on chain)', !on && eta > 0 && t.includes(`opens on ${day}`), `${t.slice(0, 160)} (routerEta ${new Date(eta * 1000).toISOString()})`);
  }

  // emergency exit (ragequit) of a fresh deposit
  await deposit('ETH privacy pool', '0.01');
  fees.eth += feeOf(10n ** 16n, BPS.deposit);
  await tab(page, 'Emergency exit');
  const before = await ethBal(USER);
  const row = page.locator('.om-row', { hasText: '0.009975 ETH' }).filter({ hasText: /ragequit|exit/i }).first();
  await row.getByRole('button', { name: 'Exit to my address' }).click();
  await authorize(page);
  await page.getByTestId('exit-msg').waitFor({ timeout: 600_000 });
  {
    const rq = (await logsOf(A.privacyPoolEth, startBlock)).find((e) => e.eventName === 'Ragequit');
    ok('emergency exit (ragequit) on Base from the wallet: the whole note back to the depositor', rq && rq.args.depositor.toLowerCase() === USER && rq.args.value === 9_975_000_000_000_000n && (await ethBal(USER)) > before, `${rq?.args.value} wei back`);
  }

  // Quantum pool: deposit → withdrawal from the wallet (PLONK + one-time ML-DSA-65 key)
  await tab(page, 'Withdraw');
  await deposit('Quantum', '0.01');
  fees.eth += feeOf(10n ** 16n, BPS.deposit);
  await waitAsp(A.quantumPoolEth, 1);
  await selectOptionContaining(page, 'note-pick', '0.009975 ETH', 'Quantum');
  await page.getByTestId('withdraw-to').fill(R3);
  await page.getByLabel('Amount (ETH)').fill('0.004');
  await page.getByTestId('withdraw-build').click();
  await page.getByTestId('action-review').waitFor({ timeout: 120_000 });
  ok('quantum pool: sent from the wallet (relayer not offered)', (await page.getByTestId('relay-mode-self').isChecked()) && (await page.getByTestId('relay-mode-relayer').isDisabled()), '');
  const b3 = await ethBal(R3);
  t1 = Date.now();
  await prove(page, 'selfrelay-request');
  await authorize(page);
  const wq = await until(async () => (await logsOf(A.quantumPoolEth, startBlock)).find((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === R3), 180_000, 'quantum withdrawal');
  const wqGas = BigInt((await rpc('eth_getTransactionReceipt', [wq.tx])).gasUsed);
  ok('Quantum pool withdrawal 0.004 ETH on Base from the wallet (PLONK + ML-DSA-65 verified on chain), below the 2^24 cap', wq.args.processor.toLowerCase() === USER && (await ethBal(R3)) - b3 === 4n * 10n ** 15n && wqGas < GAS_CAP, `${wqGas} gas, ${Math.round((Date.now() - t1) / 1000)} s incl. proof`);

  // fees: flush the pools into the real Base privacy fee sink
  for (const p of [A.privacyPoolEth, A.quantumPoolEth, A.privacyPoolUsdc]) await send(ANYONE, p, encodeFunctionData({ abi: POOL, functionName: 'flushFees' }));
  const sinkE = (await ethBal(C.privacyFeeSink)) - sinkE0;
  const sinkU = (await tokBal(USDC, C.privacyFeeSink)) - sinkU0;
  ok('the real Base privacy fee sink holds exactly the expected fees', sinkE === fees.eth + fees.margin && sinkU === fees.usdc, `ETH +${sinkE} wei (deposit fees ${fees.eth}, relay margin ${fees.margin}); USDC +${sinkU} units (deposit fee ${fees.usdc}); sink ${C.privacyFeeSink}`);

  // gas: every transaction on the fork since the start
  const head = Number(await rpc('eth_blockNumber'));
  const gasRows = [];
  for (let b = startBlock + 1; b <= head; b++) {
    const blk = await rpc('eth_getBlockByNumber', [toHex(b), true]);
    for (const tx of blk.transactions) {
      const r = await rpc('eth_getTransactionReceipt', [tx.hash]);
      gasRows.push({ block: b, from: tx.from, to: tx.to, selector: (tx.input ?? '0x').slice(0, 10), gasUsed: Number(BigInt(r.gasUsed)), status: r.status });
    }
  }
  const max = gasRows.reduce((m, r) => (r.gasUsed > m.gasUsed ? r : m), { gasUsed: 0 });
  summary.gas = gasRows;
  ok(`every transaction on the Base fork below ${GAS_CAP} gas`, gasRows.length > 0 && gasRows.every((r) => BigInt(r.gasUsed) < GAS_CAP), `${gasRows.length} transactions, largest ${max.gasUsed} gas (${max.selector} to ${max.to})`);
  ok('nothing sent to Robinhood Chain; the relayer used only its Base instance', state.sends.length === 0 && relayCalls.length > 0, [...new Set(relayCalls)].join(', '));
  ok('no page errors', errors.length === 0, errors.join('; '));
  await c.close();
  await browser.close();
} catch (e) {
  console.error('ERROR', e);
  results.push({ name: 'run', ok: false, note: String(e?.stack ?? e).slice(0, 1500) });
} finally {
  const failed = results.filter((r) => !r.ok);
  summary.results = results;
  writeFileSync(path.join(TMP, 'base-privacy-fork.json'), JSON.stringify(summary, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  if (!keep) rmSync(path.join(TMP, 'dist'), { recursive: true, force: true });
  stop();
  process.exit(failed.length ? 1 : 0);
}
