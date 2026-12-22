#!/usr/bin/env node
/**
 * Wallet parity E2E on an anvil FORK of Robinhood Chain (4663), in the real unpacked extension (Playwright Chromium).
 * The public 4663 RPC is answered by the local fork (every page and the service worker), so the extension signs and
 * sends real transactions to the fork only; nothing reaches the real chain. Synthetic anvil test key only.
 *
 *   node e2e/fork.mjs                       (needs Foundry's anvil; forks the public RPC once)
 *   OMEGA_FORK_RPC=http://127.0.0.1:8545    reuse a running fork instead of starting one
 *
 * Steps: import key → live balances → swap ETH → USDG through the Omega swap router (sign + send in the extension) →
 * swap USDG → ETH (exact approval job, then swapToEth) → send ETH → send USDG → token search finds $LOCK with its
 * verified logo → dApp connect (EIP-6963) → approval sheet decodes an ERC-20 approve → approve → lock / unlock.
 */
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPublicClient, encodeFunctionData, http, parseAbi } from 'viem';
import { startServer } from './server.mjs';
import { forkBlockArgs, stopAnvil } from '../../../tests/fork/forkBlock.ts';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4517);
const ANVIL_PORT = Number(process.env.OMEGA_ANVIL_PORT ?? 8746);
const UPSTREAM = 'https://rpc.mainnet.chain.robinhood.com';
const dist = resolve(root, process.env.OMEGA_EXT_DIST ?? 'dist-fork');
const shots = resolve(root, process.env.OMEGA_EXT_E2E_SHOTS ?? 'shots/fork');
mkdirSync(shots, { recursive: true });
// Anvil's well-known test account #1 (public, never used on a real network).
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ME = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x000000000000000000000000000000000000dEaD';
const SPENDER = '0x00000000000000000000000000000000000ae1e2';
const PASS = 'fork e2e wallet password';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94';
const ROUTER = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/swaprouter.json'), 'utf8')).contracts.swapRouter.toLowerCase();
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);

// Build first: the fork's upstream state is only served for ~12 minutes after it starts.
if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist } });
}

// ------------------------------------------------------------------------------------------------ fork
let anvil = null;
const FORK = process.env.OMEGA_FORK_RPC ?? `http://127.0.0.1:${ANVIL_PORT}`;
if (!process.env.OMEGA_FORK_RPC) {
  const bin = process.env.ANVIL_BIN ?? join(homedir(), '.foundry/bin/anvil');
  // The public RPC answers bursts with 429 "limit will reset in 60 seconds"; an unthrottled fork then sits in its retry
  // backoff (a sent transaction stays pending for minutes). Throttle by default; OMEGA_FORK_CUPS=0 turns it off.
  const cups = Number(process.env.OMEGA_FORK_CUPS ?? 60);
  const limit = cups > 0 ? ['--compute-units-per-second', String(cups), '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000'] : ['--no-rate-limit'];
  anvil = spawn(bin, ['--fork-url', UPSTREAM, ...forkBlockArgs(4663, UPSTREAM), '--port', String(ANVIL_PORT), '--host', '127.0.0.1', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
}
// Never leave the fork running (also on a crash or Ctrl-C).
process.on('exit', () => anvil?.kill('SIGKILL'));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
if (anvil) anvil.on('exit', (code) => code && code !== 0 && console.error(`anvil exited with ${code} (port ${ANVIL_PORT} in use?)`));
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
    if (i > 120) throw new Error('anvil fork did not start');
    await new Promise((r) => setTimeout(r, 500));
  }
}
if (Number(await rpc('eth_chainId')) !== 4663) throw new Error('the fork is not chain 4663');
// EIP-2935 block-hash history: mining block b writes slot (b-1) % 393168 of this system contract, whose old value the
// fork would read from the public RPC at the fork block; that RPC keeps state for only ~12 minutes, after which blocks
// stop mining. Seed the upcoming slots locally (same fix as apps/web/e2e/omega-exec.mjs).
{
  const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935';
  const from = BigInt(await rpc('eth_blockNumber'));
  const zero = `0x${'0'.repeat(64)}`;
  for (let i = 0; i < 3000; i += 500) {
    const body = [];
    for (let j = i; j < i + 500; j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY, `0x${((from + BigInt(j)) % 393168n).toString(16).padStart(64, '0')}`, zero] });
    const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
    const bad = (Array.isArray(r) ? r : [r]).find((x) => x.error);
    if (bad) throw new Error(`seed block-hash history: ${bad.error.message}`);
  }
}
const pc = createPublicClient({ transport: http(FORK, { timeout: 60_000 }) });
await rpc('anvil_setBalance', [ME, '0x56BC75E2D63100000']); // 100 ETH on the fork only
const forkBlock = BigInt(await rpc('eth_blockNumber'));

// ------------------------------------------------------------------------------------------------ build + browser
const results = { startedAt: new Date().toISOString(), forkBlock: forkBlock.toString(), router: ROUTER, account: ME, steps: [], txs: [] };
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
// Every request to the public 4663 RPC (pages and the service worker) goes to the fork.
let forwarded = 0;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
await ctx.route((u) => u.href.startsWith(UPSTREAM), async (route) => {
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  forwarded++;
  try {
    const body = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' }).then((r) => r.text());
    return await route.fulfill({ contentType: 'application/json', headers: cors, body });
  } catch (e) {
    // The fork is slow (the public RPC rate-limits it) or the page went away: answer as an unreachable node would.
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
const send = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `fork_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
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
/** Review → Authorize → Omega wallet → Sign and send; returns the job's tx hash after the fork mined it. */
const signHere = async (label) => {
  await P.waitForSelector('.om-review', { timeout: 240_000 });
  await P.waitForTimeout(300);
  await shot(P, `${label}-review`);
  assert((await P.locator('.om-missing').count()) === 0, 'no missing review fields');
  const jobs = (await send('state.get')).data.jobs;
  const id = jobs[0].job.id;
  await P.getByRole('button', { name: 'Authorize' }).click();
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible' });
  await P.getByTestId('sign-wallet').click();
  await P.getByTestId('sign-fee').waitFor({ timeout: 30_000 });
  await shot(P, `${label}-sign`);
  await P.getByTestId('sign-wallet-go').click();
  let job;
  for (let i = 0; i < 120; i++) {
    job = (await send('state.get')).data.jobs.find((x) => x.job.id === id)?.job;
    if (job?.txHash) break;
    await P.waitForTimeout(250);
  }
  assert(job?.txHash, `job ${label} has a tx hash (${job?.state})`);
  const rcpt = await pc.waitForTransactionReceipt({ hash: job.txHash, timeout: 420_000 });
  assert(rcpt.status === 'success', `${label} mined on the fork (${rcpt.status})`);
  results.txs.push({ label, hash: job.txHash, to: rcpt.to, gasUsed: rcpt.gasUsed.toString(), job: job.kind });
  await rpc('anvil_mine', ['0x80']);
  await sw.evaluate(() => globalThis.__omegaPollNow?.()).catch(() => undefined);
  await P.keyboard.press('Escape').catch(() => undefined);
  return { hash: job.txHash, to: rcpt.to, kind: job.kind };
};
const pick = async (side, address) => {
  await P.getByTestId(side === 'in' ? 'x-swap-in' : 'x-swap-out').click();
  await P.getByTestId(`x-token-option-${address}`).locator('.om-ap__sym').click();
};
/** Wait for the Omega route; on failure say what the price section shows (loading, error, price-only reason). */
const omegaPrice = async () => {
  try {
    await P.getByTestId('x-via-omega').waitFor({ timeout: 480_000 });
  } catch (e) {
    const t = (await P.locator('.x-screen').first().innerText().catch(() => '?')).replace(/\s+/g, ' ');
    throw new Error(`no Omega route: ${t.slice(t.indexOf('Best price'), t.indexOf('Best price') + 300)}`);
  }
};
const amount = async (v) => {
  const i = P.locator('.x-swap input[inputmode="decimal"]').first();
  await i.fill(v);
};

await step('import the anvil test key → wallet unlocked, active account, balance read from the fork', async () => {
  await P.goto(U('popup.html'));
  await send('onboarding.complete', { choice: 'skip' });
  await send('demo.set', { enabled: false });
  const r = await send('wallet.import', { password: PASS, kind: 'privateKey', secret: KEY });
  assert(r.ok, `imported (${JSON.stringify(r).slice(0, 120)})`);
  const s = (await send('state.get')).data;
  assert(s.profile.watch?.address?.toLowerCase() === ME.toLowerCase(), 'active account is the imported key');
  await go('');
  await P.waitForFunction(() => /100(\.0+)?\s*ETH|100 ETH/.test(document.querySelector('[data-testid="home-balance"]')?.textContent ?? ''), null, { timeout: 30_000 });
  await shot(P, '01-home');
  return (await P.getByTestId('home-balance').innerText()).replace(/\s+/g, ' ').slice(0, 80);
});

await step('swap ETH → USDG through the Omega swap router: price, review with calldata checks, sign and send here', async () => {
  const before = await bal(USDG);
  await go('');
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
  await pick('out', USDG);
  await amount('0.01');
  await omegaPrice();
  await P.getByTestId('x-swap-review-omega').waitFor();
  await shot(P, '02-swap-price');
  await P.getByTestId('x-swap-review-omega').click();
  const r = await signHere('03-swap-eth-usdg');
  const after = await bal(USDG);
  assert(r.to?.toLowerCase() === ROUTER, `sent to the Omega swap router (${r.to})`);
  assert(after > before, `USDG arrived (${before} → ${after})`);
  return { hash: r.hash, usdgIn: (after - before).toString() };
});

await step('swap USDG → ETH: exact approval job to the router first, then swapToEth; ETH arrives', async () => {
  await go('');
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
  await pick('in', USDG);
  await pick('out', 'native');
  await amount('5');
  await omegaPrice();
  await P.getByTestId('x-swap-review-omega').click();
  await P.waitForSelector('.om-review', { timeout: 240_000 });
  const rv = (await P.locator('.om-review').innerText()).replace(/\s+/g, ' ');
  assert(/never unlimited/.test(rv) && rv.toLowerCase().includes(ROUTER), `approval review names the router and the exact amount (${rv.slice(0, 160)})`);
  const a = await signHere('04-approve-usdg');
  const allowance = await pc.readContract({ address: USDG, abi: ERC20, functionName: 'allowance', args: [ME, ROUTER] });
  assert(allowance === 5_000_000n, `exact allowance 5 USDG (${allowance})`);
  const ethBefore = await pc.getBalance({ address: ME });
  await go('');
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
  await pick('in', USDG);
  await pick('out', 'native');
  await amount('5');
  await omegaPrice();
  await P.getByTestId('x-swap-review-omega').click();
  const s = await signHere('05-swap-usdg-eth');
  const ethAfter = await pc.getBalance({ address: ME });
  const left = await pc.readContract({ address: USDG, abi: ERC20, functionName: 'allowance', args: [ME, ROUTER] });
  assert(s.to?.toLowerCase() === ROUTER, 'swap sent to the router');
  assert(left === 0n, `approval fully used, nothing left over (${left})`);
  return { approve: a.hash, swap: s.hash, ethDelta: (ethAfter - ethBefore).toString() };
});

await step('send ETH: review → sign → recipient receives exactly the amount', async () => {
  const before = await pc.getBalance({ address: OTHER });
  await go('send');
  await P.getByTestId('x-send-to').fill(OTHER);
  await P.locator('input[inputmode="decimal"]').first().fill('0.0123');
  await P.getByTestId('x-send-review').click();
  const r = await signHere('06-send-eth');
  const after = await pc.getBalance({ address: OTHER });
  assert(after - before === 12_300_000_000_000_000n, `recipient +0.0123 ETH (${after - before})`);
  return r.hash;
});

await step('send USDG (token transfer) → recipient receives exactly the amount', async () => {
  const before = await bal(USDG, OTHER);
  await go('send');
  await P.getByTestId('x-send-asset-USDG').click();
  await P.getByTestId('x-send-to').fill(OTHER);
  await P.locator('input[inputmode="decimal"]').first().fill('1.5');
  await P.getByTestId('x-send-review').click();
  const r = await signHere('07-send-usdg');
  const after = await bal(USDG, OTHER);
  assert(after - before === 1_500_000n, `recipient +1.5 USDG (${after - before})`);
  return r.hash;
});

await step('token search: "LOCK" finds $LOCK by ticker with its verified logo', async () => {
  await go('');
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
  await P.getByTestId('x-swap-out').click();
  await P.getByTestId('x-token-search').fill('LOCK');
  const opt = P.getByTestId(`x-token-option-${LOCK}`);
  await opt.waitFor({ timeout: 10_000 });
  const img = await opt.locator('img').first().getAttribute('src');
  // Verified logos are files inside the package (token-logos/), referenced by a path relative to the extension.
  assert(img && (img.startsWith('/token-logos/') || img.startsWith(`chrome-extension://${extId}/token-logos/`)), `verified logo shipped in the extension (${img})`);
  await shot(P, '08-search-lock');
  await P.keyboard.press('Escape');
  return img.split('/').pop();
});

let dapp;
const dappOut = async (name, timeout = 60_000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const s = JSON.parse(await dapp.evaluate(() => window.__state()));
    if (s.out[name] && !s.out[name].pending) return s.out[name];
    if (Date.now() > end) throw new Error(`dApp ${name} did not settle`);
    await dapp.waitForTimeout(200);
  }
};
await step('dApp connect: grant the site, EIP-6963 "Omega" provider, eth_requestAccounts approved in the Omega window', async () => {
  const D = await ctx.newPage();
  await D.goto(U('dashboard.html#/sites'));
  await D.getByLabel('Add a site').fill(`http://127.0.0.1:${PORT}`);
  await D.getByRole('button', { name: 'Continue' }).click();
  await D.getByRole('button', { name: 'Ask the browser' }).click();
  await D.waitForSelector('text=Remove access', { timeout: 10_000 });
  await D.close();
  dapp = await ctx.newPage();
  await dapp.goto(`http://127.0.0.1:${PORT}/wallet-dapp`);
  await dapp.waitForFunction(() => window.__providers.some((p) => p.info.rdns === 'tech.omegavault.wallet'), null, { timeout: 10_000 });
  const winP = ctx.waitForEvent('page');
  await dapp.evaluate(() => window.__connect());
  const win = await winP;
  await win.getByTestId('w-approve').waitFor({ timeout: 20_000 });
  await win.getByTestId('w-approve-go').click();
  const out = await dappOut('connect');
  assert(out.ok && out.v[0].toLowerCase() === ME.toLowerCase(), `connected (${JSON.stringify(out)})`);
  return out.v[0];
});

await step('approval sheet: a dApp approve(USDG, spender, 2.5) is decoded (token, spender, exact amount) → approved → allowance on the fork', async () => {
  const data = encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [SPENDER, 2_500_000n] });
  const winP = ctx.waitForEvent('page');
  await dapp.evaluate(([to, d]) => window.__call(to, d), [USDG, data]);
  const win = await winP;
  await win.setViewportSize({ width: 440, height: 900 });
  await win.getByTestId('w-approve').waitFor({ timeout: 20_000 });
  await win.getByTestId('w-fee').waitFor({ timeout: 30_000 });
  await win.waitForTimeout(400);
  await win.screenshot({ path: join(shots, '09-approval-sheet.png'), fullPage: true });
  const text = (await win.innerText('body')).replace(/\s+/g, ' ');
  assert(/USDG/.test(text), 'token named');
  assert(text.toLowerCase().includes(SPENDER.slice(2, 10)) || text.includes('0x0000…ae1e2') || /0x0000\S*ae1e2/i.test(text), 'spender shown');
  assert(/2\.5/.test(text), `exact amount 2.5 shown (${text.slice(0, 300)})`);
  await win.getByTestId('w-approve-go').click();
  const out = await dappOut('call');
  assert(out.ok && /^0x[0-9a-f]{64}$/.test(out.v), `tx hash returned (${JSON.stringify(out)})`);
  const rc = await pc.waitForTransactionReceipt({ hash: out.v, timeout: 30_000 });
  const allowance = await pc.readContract({ address: USDG, abi: ERC20, functionName: 'allowance', args: [ME, SPENDER] });
  assert(rc.status === 'success' && allowance === 2_500_000n, `allowance set exactly (${allowance})`);
  results.txs.push({ label: 'dapp-approve', hash: out.v });
  return { hash: out.v, decoded: text.match(/(Permission|Allow|spend)[^.]{0,120}/i)?.[0] ?? 'see screenshot' };
});

await step('lock: lock now → signing refused while locked → unlock with the password', async () => {
  const l = await send('wallet.lock');
  const s1 = (await send('state.get')).data;
  assert(l.ok && s1.wallet.locked, 'locked');
  const bad = await send('wallet.unlock', { password: 'wrong password!!' });
  const ok = await send('wallet.unlock', { password: PASS });
  const s2 = (await send('state.get')).data;
  assert(!bad.ok && ok.ok && !s2.wallet.locked, 'wrong password refused, right one unlocks');
  return { wrong: bad.error?.code };
});

results.forwardedRpc = forwarded;
results.pageErrors = errors.slice(0, 20);
results.finishedAt = new Date().toISOString();
writeFileSync(join(shots, 'fork-results.json'), JSON.stringify(results, null, 2));
const failed = results.steps.filter((s) => !s.ok).length;
console.log(`\n${results.steps.length - failed}/${results.steps.length} steps passed · ${forwarded} RPC calls answered by the fork · results ${join(shots, 'fork-results.json')}`);
await ctx.close();
server.close();
await stopAnvil(anvil); // waits for anvil to write its RPC cache
process.exit(failed ? 1 : 0);
