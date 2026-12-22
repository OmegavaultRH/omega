#!/usr/bin/env node
/**
 * Base (8453) E2E on an anvil FORK of Base, in the real unpacked extension (Playwright Chromium), against the REAL
 * deployed Omega contracts on Base (contracts/deployments/8453/omega.json: OmegaSwapRouter, payments fee sink). The
 * public Base RPC is answered by the local fork (every page and the service worker), so the extension signs and sends
 * real transactions to the fork only; nothing reaches Base.
 *
 *   node e2e/baseFork.mjs                   (needs Foundry's anvil; forks https://mainnet.base.org, read only)
 *   OMEGA_FORK_RPC=http://127.0.0.1:8545    reuse a running Base fork instead of starting one
 *
 * Steps: import key → choose Base in the network sheet → Base balances (ETH, USDC, WETH) → receive shows the Base
 * note → screens Base does not offer here say so → swap ETH → USDC through the Omega swap router (0.30% to the Base
 * payments sink) → swap USDC → ETH (exact approval, then swapToEth) → send ETH → send USDC → every Base transaction's
 * gas limit is at most 2^24 and the sign sheet's maximum includes Base's data fee → send ETH through "My other wallet"
 * (the web app handoff gets the Base job; the test plays the user's wallet on the fork, reports the hash for 8453, and
 * the extension polls the job to inclusion). Synthetic random key, fork only.
 */
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startServer } from './server.mjs';
import { forkBlockArgs, stopAnvil } from '../../../tests/fork/forkBlock.ts';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4519);
const ANVIL_PORT = Number(process.env.OMEGA_ANVIL_PORT ?? 8748);
const UPSTREAM = 'https://mainnet.base.org';
const dist = resolve(root, process.env.OMEGA_EXT_DIST ?? 'dist-base-fork');
const shots = resolve(root, process.env.OMEGA_EXT_E2E_SHOTS ?? 'shots/base-fork');
mkdirSync(shots, { recursive: true });
// A fresh random key per run, funded on the fork only. Not anvil's well-known accounts: on Base mainnet those carry an
// EIP-7702 delegation (eth_getCode = 0xef0100…) that forwards incoming ETH, so a swap to plain ETH for them is
// (correctly) refused by the router's delivered-amount check.
const KEY = generatePrivateKey();
const ME = privateKeyToAccount(KEY).address;
const OTHER = '0x000000000000000000000000000000000000dEaD';
const PASS = 'base fork e2e wallet password';
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const GAS_CAP = 16_777_216n;
const DEPLOYED = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/8453/omega.json'), 'utf8')).contracts;
const ROUTER = DEPLOYED.swapRouter.toLowerCase();
const SINK = DEPLOYED.paymentsFeeSink.toLowerCase();
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
// Uniswap v4 on Base (same constants as apps/web/e2e/base-swap-fork.mjs).
const V4_POOL_MANAGER = '0x498581ff718922c3f8e6a244956af099b2652b2b';
const V4_POOLS_SLOT = 6n;
const V4_PARAMS = [[100, 1], [500, 10], [3000, 60], [10000, 200]];

if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist, OMEGA_EXT_BASE_RPC_URL: '', VITE_OMEGA_BASE_RPC_URL: '' } });
}

// ------------------------------------------------------------------------------------------------ fork
let anvil = null;
const FORK = process.env.OMEGA_FORK_RPC ?? `http://127.0.0.1:${ANVIL_PORT}`;
if (!process.env.OMEGA_FORK_RPC) {
  const bin = process.env.ANVIL_BIN ?? join(homedir(), '.foundry/bin/anvil');
  const cups = Number(process.env.OMEGA_FORK_CUPS ?? 100);
  const limit = cups > 0 ? ['--compute-units-per-second', String(cups), '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000'] : ['--no-rate-limit'];
  anvil = spawn(bin, ['--fork-url', UPSTREAM, ...forkBlockArgs(8453, UPSTREAM), '--chain-id', '8453', '--port', String(ANVIL_PORT), '--host', '127.0.0.1', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
}
process.on('exit', () => anvil?.kill('SIGKILL'));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
const rpc = async (method, params = []) => {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
for (let i = 0; ; i++) {
  try {
    await rpc('eth_chainId');
    break;
  } catch {
    if (i > 120) throw new Error('anvil fork did not start (is https://mainnet.base.org reachable?)');
    await new Promise((r) => setTimeout(r, 500));
  }
}
if (Number(await rpc('eth_chainId')) !== 8453) throw new Error('the fork is not chain 8453');
if (!/^anvil/i.test(await rpc('web3_clientVersion'))) throw new Error('not an anvil node');
// EIP-2935 block-hash history: seed the slots the next blocks write, so mining never needs old remote state.
{
  const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935';
  const from = BigInt(await rpc('eth_blockNumber'));
  const zero = `0x${'0'.repeat(64)}`;
  for (let i = 0; i < 2000; i += 500) {
    const body = [];
    for (let j = i; j < i + 500; j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY, `0x${((from + BigInt(j)) % 8191n).toString(16).padStart(64, '0')}`, zero] });
    await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
}
// The real Omega contracts are on the fork (code at the deployed addresses).
for (const [k, a] of [['swapRouter', ROUTER], ['paymentsFeeSink', SINK]]) if ((await rpc('eth_getCode', [a, 'latest'])).length < 4) throw new Error(`no code at the deployed ${k} ${a}`);
// Hookless v4 pools of ETH/WETH-USDC are switched off on the LOCAL fork only: a v4 quote walks the tick bitmap one remote
// read at a time on a fork (minutes). Uniswap v2/v3 routes stay; the v4 leg of the router is covered by the forge fork test.
for (const x of ['0x0000000000000000000000000000000000000000', WETH]) {
  for (const [fee, tickSpacing] of V4_PARAMS) {
    const [c0, c1] = BigInt(x) < BigInt(USDC) ? [x, USDC] : [USDC, x];
    const id = keccak256(encodeAbiParameters([{ type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }], [{ currency0: getAddress(c0), currency1: getAddress(c1), fee, tickSpacing, hooks: '0x0000000000000000000000000000000000000000' }]));
    await rpc('anvil_setStorageAt', [V4_POOL_MANAGER, keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, V4_POOLS_SLOT])), toHex(0n, { size: 32 })]);
  }
}
const pc = createPublicClient({ transport: http(FORK, { timeout: 60_000 }) });
if ((await rpc('eth_getCode', [ME, 'latest'])) !== '0x') throw new Error('the fresh test account has code on the fork');
await rpc('anvil_setBalance', [ME, '0x56BC75E2D63100000']); // 100 ETH on the fork only
// 100 USDC on the fork only (FiatToken v2.2 balances: mapping slot 9).
await rpc('anvil_setStorageAt', [USDC, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [ME, 9n])), toHex(100_000_000n, { size: 32 })]);
const forkBlock = BigInt(await rpc('eth_blockNumber'));

// ------------------------------------------------------------------------------------------------ browser
const results = { startedAt: new Date().toISOString(), chainId: 8453, forkBlock: forkBlock.toString(), router: ROUTER, paymentsFeeSink: SINK, account: ME, gasCap: GAS_CAP.toString(), steps: [], txs: [] };
const step = async (name, fn) => {
  const t = performance.now();
  try {
    const detail = await fn();
    results.steps.push({ name, ok: true, ms: Math.round(performance.now() - t), ...(detail ? { detail } : {}) });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  } catch (e) {
    results.steps.push({ name, ok: false, ms: Math.round(performance.now() - t), error: String(e?.message ?? e).split('\n')[0] });
    console.log(`  ✗ ${name} — ${String(e?.message ?? e).split('\n')[0]}`);
    await P?.screenshot({ path: join(shots, `FAIL-${results.steps.length}.png`) }).catch(() => undefined);
  }
};
const assert = (c, m) => {
  if (!c) throw new Error(`assertion failed: ${m}`);
};

const server = await startServer(PORT);
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`], viewport: { width: 380, height: 640 } });
// Every request to the public Base RPC (pages and the service worker) goes to the fork.
let forwarded = 0;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
await ctx.route((u) => u.href.startsWith(UPSTREAM), async (route) => {
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  forwarded++;
  try {
    const body = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' }).then((r) => r.text());
    return await route.fulfill({ contentType: 'application/json', headers: cors, body });
  } catch (e) {
    return route.fulfill({ status: 504, headers: cors, body: String(e?.message ?? e) }).catch(() => undefined);
  }
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const U = (p) => `chrome-extension://${extId}/${p}`;
const errors = [];
const P = await ctx.newPage();
P.on('pageerror', (e) => errors.push(e.message));
const send = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `bfork_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
const shot = (p, n) => p.screenshot({ path: join(shots, `${n}.png`) });
const bal = (token, who = ME) => pc.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [who] });
const go = async (route) => {
  await P.goto(U('popup.html'));
  await P.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
  if (route) {
    await P.keyboard.press('Control+k');
    await P.waitForSelector('[role="dialog"] input, dialog[open] input', { timeout: 3000 });
    await P.keyboard.type(route, { delay: 15 });
    await P.keyboard.press('Enter');
  }
};
/** Review → Authorize → Omega wallet → Sign and send; returns the job's tx (hash, gas limit, gas used) after the fork mined it. */
const signHere = async (label) => {
  await P.waitForSelector('.om-review', { timeout: 240_000 });
  await P.waitForTimeout(300);
  await shot(P, `${label}-review`);
  assert((await P.locator('.om-missing').count()) === 0, 'no missing review fields');
  const review = (await P.locator('.om-review').innerText()).replace(/\s+/g, ' ');
  assert(/Base · 8453/.test(review), `the review names Base (${review.slice(0, 160)})`);
  const jobs = (await send('state.get')).data.jobs;
  const id = jobs[0].job.id;
  assert(jobs[0].job.material.chainId === 8453, 'job is for chain 8453');
  await P.getByRole('button', { name: 'Authorize' }).click();
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible' });
  assert(await P.getByTestId('sign-web').isEnabled(), 'My other wallet (the web app handoff) is offered for Base jobs in this build');
  await P.getByTestId('sign-wallet').click();
  await P.getByTestId('sign-fee').waitFor({ timeout: 60_000 });
  const sheet = (await P.getByTestId('sign-sheet').innerText()).replace(/\s+/g, ' ');
  assert(/Includes Base’s data fee/.test(sheet), `sign sheet: the maximum includes Base's data fee (${sheet.slice(0, 200)})`);
  const maxFee = (await P.getByTestId('sign-fee').innerText()).trim();
  await shot(P, `${label}-sign`);
  await P.getByTestId('sign-wallet-go').click();
  let job;
  for (let i = 0; i < 240; i++) {
    job = (await send('state.get')).data.jobs.find((x) => x.job.id === id)?.job;
    if (job?.txHash) break;
    await P.waitForTimeout(250);
  }
  assert(job?.txHash, `job ${label} has a tx hash (${job?.state} ${JSON.stringify(job?.error ?? '')})`);
  const rcpt = await pc.waitForTransactionReceipt({ hash: job.txHash, timeout: 420_000 });
  const tx = await pc.getTransaction({ hash: job.txHash });
  assert(rcpt.status === 'success', `${label} mined on the fork (${rcpt.status})`);
  assert(tx.chainId === 8453, `signed for chain 8453 (${tx.chainId})`);
  assert(tx.gas <= GAS_CAP, `gas limit ${tx.gas} ≤ 2^24`);
  results.txs.push({ label, hash: job.txHash, to: rcpt.to, gasLimit: tx.gas.toString(), gasUsed: rcpt.gasUsed.toString(), job: job.kind, maxFeeShown: maxFee });
  await rpc('anvil_mine', ['0x10']);
  await sw.evaluate(() => globalThis.__omegaPollNow?.()).catch(() => undefined);
  await P.keyboard.press('Escape').catch(() => undefined);
  return { hash: job.txHash, to: rcpt.to, kind: job.kind, gasLimit: tx.gas, gasUsed: rcpt.gasUsed };
};
const pick = async (side, address) => {
  await P.getByTestId(side === 'in' ? 'x-swap-in' : 'x-swap-out').click();
  await P.getByTestId(`x-token-option-${address}`).locator('.om-ap__sym').click();
};
const omegaPrice = async () => {
  try {
    await P.getByTestId('x-via-omega').waitFor({ timeout: 480_000 });
  } catch (e) {
    const t = (await P.locator('.x-screen').first().innerText().catch(() => '?')).replace(/\s+/g, ' ');
    throw new Error(`no Omega route: ${t.slice(t.indexOf('Best price'), t.indexOf('Best price') + 300)}`);
  }
};
/** Type the amount, then wait past the 450 ms debounce so the price shown is for this amount, not the previous one. */
const amount = async (v) => {
  await P.locator('.x-swap input[inputmode="decimal"]').first().fill(v);
  await P.waitForTimeout(800);
};
const openSwap = async () => {
  await go('');
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
};

await step('import a fresh test key → wallet unlocked, active account', async () => {
  await P.goto(U('popup.html'));
  await send('onboarding.complete', { choice: 'skip' });
  await send('demo.set', { enabled: false });
  const r = await send('wallet.import', { password: PASS, kind: 'privateKey', secret: KEY });
  assert(r.ok, `imported (${JSON.stringify(r).slice(0, 120)})`);
  const s = (await send('state.get')).data;
  assert(s.profile.watch?.address?.toLowerCase() === ME.toLowerCase(), 'active account is the imported key');
  assert(!s.walletChains.includes(8453), 'websites are not offered Base');
});

await step('choose Base in the network sheet → Base balances: 100 ETH, 100 USDC, WETH, read from the fork', async () => {
  await go('');
  await P.getByTestId('home-account').click();
  await P.getByTestId('net-8453').click();
  await P.waitForFunction(() => /Balance on Base/.test(document.querySelector('[data-testid="home-balance"]')?.textContent ?? ''), null, { timeout: 15_000 });
  await P.waitForFunction(() => /100(\.0+)?\s*ETH/.test(document.querySelector('[data-testid="home-balance"]')?.textContent ?? ''), null, { timeout: 60_000 });
  await P.getByTestId('home-tokens').waitFor({ timeout: 60_000 });
  const toks = (await P.getByTestId('home-tokens').innerText()).replace(/\s+/g, ' ');
  assert(/USDC/.test(toks) && /WETH/.test(toks) && /100/.test(toks), `Base tokens listed (${toks.slice(0, 160)})`);
  assert((await P.getByTestId('qa-bridge').count()) === 0, 'no Bridge quick action on Base');
  assert((await send('state.get')).data.profile.chainId === 8453, 'profile on Base');
  await shot(P, '01-home-base');
  return toks.slice(0, 120);
});

await step('receive on Base: the address with the Base note; bridge and HoodLock screens say they are not on Base', async () => {
  await go('receive');
  await P.waitForSelector('text=Ask the sender to choose', { timeout: 10_000 });
  const t = (await P.locator('.x-screen').first().innerText()).replace(/\s+/g, ' ');
  assert(/Base \(8453\)/.test(t) || /Base · 8453/.test(t), `receive names Base (${t.slice(0, 160)})`);
  await shot(P, '02-receive-base');
  for (const r of ['bridge', 'hoodlock']) {
    await go(r);
    await P.getByTestId('not-on-network').waitFor({ timeout: 10_000 });
  }
  await P.waitForTimeout(500);
  await shot(P, '03-not-on-base');
});

let swapFeeWeth = 0n;
await step('swap ETH → USDC on Base through the real Omega swap router: 0.30% in WETH to the Base payments sink, USDC to the user', async () => {
  const before = await bal(USDC);
  const sink0 = await bal(WETH, SINK);
  await openSwap();
  await pick('out', USDC);
  await amount('0.01');
  await omegaPrice();
  await shot(P, '04-swap-price');
  await P.getByTestId('x-swap-review-omega').click();
  const r = await signHere('05-swap-eth-usdc');
  const after = await bal(USDC);
  swapFeeWeth = (await bal(WETH, SINK)) - sink0;
  assert(r.to?.toLowerCase() === ROUTER, `sent to the deployed Omega swap router (${r.to})`);
  assert(after > before, `USDC arrived (${before} → ${after})`);
  assert(swapFeeWeth === (10n ** 16n * 30n) / 10_000n, `sink got exactly 0.30% of 0.01 ETH in WETH (${swapFeeWeth})`);
  assert((await bal(WETH, ROUTER)) === 0n && (await bal(USDC, ROUTER)) === 0n, 'nothing left in the router');
  return { hash: r.hash, usdcIn: (after - before).toString(), feeWethWei: swapFeeWeth.toString(), gasUsed: r.gasUsed.toString() };
});

await step('swap USDC → ETH on Base: exact approval to the router first, then swapToEth; 0.30% in USDC to the sink', async () => {
  await openSwap();
  await pick('in', USDC);
  await pick('out', 'native');
  await amount('20');
  await omegaPrice();
  await P.getByTestId('x-swap-review-omega').click();
  await P.waitForSelector('.om-review', { timeout: 240_000 });
  const rv = (await P.locator('.om-review').innerText()).replace(/\s+/g, ' ');
  assert(/never unlimited/.test(rv) && /\b20(\.0+)? USDC/.test(rv) && rv.toLowerCase().includes(ROUTER), `approval review names the router and the exact amount (${rv.slice(0, 200)})`);
  const a = await signHere('06-approve-usdc');
  const allowance = await pc.readContract({ address: USDC, abi: ERC20, functionName: 'allowance', args: [ME, ROUTER] });
  assert(allowance === 20_000_000n, `exact allowance 20 USDC (${allowance})`);
  const eth0 = await pc.getBalance({ address: ME });
  const sink0 = await bal(USDC, SINK);
  await openSwap();
  await pick('in', USDC);
  await pick('out', 'native');
  await amount('20');
  await omegaPrice();
  await P.getByTestId('x-swap-review-omega').click();
  const s = await signHere('07-swap-usdc-eth');
  const fee = (await bal(USDC, SINK)) - sink0;
  const left = await pc.readContract({ address: USDC, abi: ERC20, functionName: 'allowance', args: [ME, ROUTER] });
  assert(s.to?.toLowerCase() === ROUTER, 'swap sent to the router');
  assert(fee === (20_000_000n * 30n) / 10_000n, `sink got exactly 0.30% of 20 USDC (${fee})`);
  assert(left === 0n, `approval fully used (${left})`);
  assert((await pc.getBalance({ address: ME })) > eth0, 'plain ETH arrived');
  return { approve: a.hash, swap: s.hash, feeUsdcUnits: fee.toString(), gasUsed: { approve: a.gasUsed.toString(), swap: s.gasUsed.toString() } };
});

await step('send ETH on Base: test run + data fee in the review → sign → recipient receives exactly the amount', async () => {
  const before = await pc.getBalance({ address: OTHER });
  await go('send');
  await P.getByTestId('x-send-to').fill(OTHER);
  await P.locator('input[inputmode="decimal"]').first().fill('0.0123');
  await P.getByTestId('x-send-review').click();
  await P.waitForSelector('.om-review', { timeout: 120_000 });
  const rv = (await P.locator('.x-screen').first().innerText()).replace(/\s+/g, ' ');
  assert(/Test run worked/.test(rv) && /data fee/.test(rv), `review shows the test run and the data fee (${rv.slice(0, 240)})`);
  const r = await signHere('08-send-eth');
  const after = await pc.getBalance({ address: OTHER });
  assert(after - before === 12_300_000_000_000_000n, `recipient +0.0123 ETH (${after - before})`);
  return { hash: r.hash, gasUsed: r.gasUsed.toString() };
});

await step('send USDC on Base (token transfer) → recipient receives exactly the amount', async () => {
  const before = await bal(USDC, OTHER);
  await go('send');
  await P.getByTestId('x-send-asset-USDC').click();
  await P.getByTestId('x-send-to').fill(OTHER);
  await P.locator('input[inputmode="decimal"]').first().fill('1.5');
  await P.getByTestId('x-send-review').click();
  const r = await signHere('09-send-usdc');
  const after = await bal(USDC, OTHER);
  assert(after - before === 1_500_000n, `recipient +1.5 USDC (${after - before})`);
  return { hash: r.hash, gasUsed: r.gasUsed.toString() };
});

await step('send ETH on Base through My other wallet: the web app handoff gets the Base job, the hash is reported for 8453 and polled to final', async () => {
  const before = await pc.getBalance({ address: OTHER });
  await go('send');
  await P.getByTestId('x-send-to').fill(OTHER);
  await P.locator('input[inputmode="decimal"]').first().fill('0.0042');
  await P.getByTestId('x-send-review').click();
  await P.waitForSelector('.om-review', { timeout: 120_000 });
  const id = (await send('state.get')).data.jobs[0].job.id;
  await P.getByRole('button', { name: 'Authorize' }).click();
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible' });
  const hint = (await P.getByTestId('sign-web').innerText()).replace(/\s+/g, ' ');
  assert(!/Not for Base/.test(hint) && /Opens the Omega website/.test(hint), `the website option is offered (${hint})`);
  assert(await P.getByTestId('sign-web').isEnabled(), 'My other wallet is enabled for this Base job');
  // The local web app stand-in (server.mjs /handoff) would report a synthetic hash by itself; with ?auto=0 it only
  // fetches (the same single-use link the sheet opens), and this test plays the user's own wallet: it sends the fetched
  // transaction on the FORK (impersonated sender, explicit gas limit below 2^24, as the web app's handoff page does on
  // Base) and reports the real hash from the page.
  const h = await send('jobs.handoff', { jobId: id });
  assert(h.ok, `handoff link for the Base job (${JSON.stringify(h).slice(0, 160)})`);
  const web = await ctx.newPage();
  await web.goto(h.data.url.replace('/handoff#', '/handoff?auto=0#'));
  await web.waitForFunction(() => window.__got !== undefined, null, { timeout: 15_000 });
  const got = await web.evaluate(() => window.__got);
  const token = new URLSearchParams(h.data.url.split('#')[1]).get('t');
  assert(got.ok && got.data.tx.chainId === 8453 && got.data.from.toLowerCase() === ME.toLowerCase() && got.data.tx.to.toLowerCase() === OTHER.toLowerCase(), `the web app received the Base job (${JSON.stringify(got).slice(0, 200)})`);
  const est = BigInt(await rpc('eth_estimateGas', [{ from: ME, to: got.data.tx.to, data: got.data.tx.data, value: toHex(BigInt(got.data.tx.value)) }]));
  const gas = (est * 13n) / 10n + 30_000n;
  assert(gas < GAS_CAP, `gas limit ${gas} < 2^24`);
  await rpc('anvil_impersonateAccount', [ME]);
  const hash = await rpc('eth_sendTransaction', [{ from: ME, to: got.data.tx.to, data: got.data.tx.data, value: toHex(BigInt(got.data.tx.value)), gas: toHex(gas) }]);
  await rpc('anvil_stopImpersonatingAccount', [ME]);
  const rcpt = await pc.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert(rcpt.status === 'success', 'mined on the fork');
  const wrong = await web.evaluate(([ext, jobId, token, txHash]) => new Promise((r) => chrome.runtime.sendMessage(ext, { v: 1, id: 'web_base_rep_bad', type: 'handoff.report', payload: { jobId, token, txHash, chainId: 4663 } }, r)), [extId, id, token, hash]);
  assert(!wrong.ok && wrong.error.code === 'invalid_payload', `a report for another chain is refused (${JSON.stringify(wrong)})`);
  const rep = await web.evaluate(([ext, jobId, token, txHash]) => new Promise((r) => chrome.runtime.sendMessage(ext, { v: 1, id: 'web_base_rep_ok', type: 'handoff.report', payload: { jobId, token, txHash, chainId: 8453 } }, r)), [extId, id, token, hash]);
  assert(rep.ok && rep.data.state === 'submitted', `reported for chain 8453 (${JSON.stringify(rep)})`);
  await web.close();
  await rpc('anvil_mine', ['0x10']);
  let job;
  for (let i = 0; i < 120; i++) {
    await sw.evaluate(() => globalThis.__omegaPollNow?.()).catch(() => undefined);
    job = (await send('state.get')).data.jobs.find((x) => x.job.id === id)?.job;
    if (job?.state === 'finalized' || job?.state === 'confirming') break;
    await P.waitForTimeout(500);
  }
  assert(job?.txHash === hash && (job.state === 'finalized' || job.state === 'confirming'), `the Base job is tracked to inclusion (${job?.state})`);
  const after = await pc.getBalance({ address: OTHER });
  assert(after - before === 4_200_000_000_000_000n, `recipient +0.0042 ETH (${after - before})`);
  await P.keyboard.press('Escape').catch(() => undefined);
  return { hash, state: job.state, gasLimit: gas.toString(), gasUsed: rcpt.gasUsed.toString() };
});

await step('every Base transaction: chain 8453, gas limit ≤ 2^24; switching back to Robinhood Chain works', async () => {
  assert(results.txs.length >= 5, `five Base transactions (${results.txs.length})`);
  for (const t of results.txs) assert(BigInt(t.gasLimit) <= GAS_CAP, `${t.label} gas ${t.gasLimit}`);
  await go('bridge');
  await P.getByTestId('switch-robinhood').click();
  for (let i = 0; i < 40 && (await send('state.get')).data.profile.chainId !== 4663; i++) await P.waitForTimeout(100);
  assert((await send('state.get')).data.profile.chainId === 4663, 'back on Robinhood Chain');
  return results.txs.map((t) => `${t.label}: limit ${t.gasLimit}, used ${t.gasUsed}`).join('; ');
});

results.forwardedRpc = forwarded;
results.pageErrors = errors.slice(0, 20);
results.finishedAt = new Date().toISOString();
writeFileSync(join(shots, 'base-fork-results.json'), JSON.stringify(results, null, 2));
const failed = results.steps.filter((s) => !s.ok).length;
console.log(`\n${results.steps.length - failed}/${results.steps.length} steps passed · ${forwarded} RPC calls answered by the fork · results ${join(shots, 'base-fork-results.json')}`);
await ctx.close();
server.close();
await stopAnvil(anvil); // waits for anvil to write its RPC cache
process.exit(failed ? 1 : 0);
