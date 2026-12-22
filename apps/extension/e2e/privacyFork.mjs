#!/usr/bin/env node
/**
 * Privacy pool E2E on an anvil FORK of Robinhood Chain (4663), entirely in the real unpacked extension (Playwright
 * Chromium): notes file, a deposit into the Omega ETH privacy pool signed by the extension's Omega wallet, then the
 * emergency exit (ragequit) whose PLONK proof is made inside the extension from the published proving keys (downloaded
 * and checked against the pin built into the extension) and verified by the pool's on-chain verifier.
 * Synthetic anvil test key only; nothing reaches the real chain.
 *
 *   node e2e/privacyFork.mjs              (needs Foundry's anvil; forks the public RPC once)
 */
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPublicClient, encodeFunctionData, http, parseAbi } from 'viem';
import { startServer } from './server.mjs';
import { forkBlockArgs, stopAnvil } from '../../../tests/fork/forkBlock.ts';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4518);
const ANVIL_PORT = Number(process.env.OMEGA_ANVIL_PORT ?? 8747);
const UPSTREAM = 'https://rpc.mainnet.chain.robinhood.com';
const dist = resolve(root, process.env.OMEGA_EXT_DIST ?? 'dist-fork');
const shots = resolve(root, process.env.OMEGA_EXT_E2E_SHOTS ?? 'shots/privacy-fork');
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
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_PRIVACY_RELAYER_URL: `http://127.0.0.1:${PORT}`, OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist } });
}

// ------------------------------------------------------------------------------------------------ fork
let anvil = null;
const FORK = process.env.OMEGA_FORK_RPC ?? `http://127.0.0.1:${ANVIL_PORT}`;
if (!process.env.OMEGA_FORK_RPC) {
  const bin = process.env.ANVIL_BIN ?? join(homedir(), '.foundry/bin/anvil');
  // The public RPC answers bursts with 429 "limit will reset in 60 seconds"; an unthrottled fork then sits in its retry
  // backoff (a sent transaction stays pending for minutes). Throttle by default; OMEGA_FORK_CUPS=0 turns it off.
  // OMEGA_FORK_UPSTREAM: a private 4663 RPC with archive state (never committed). The fork reads from it; the extension
  // still calls the public RPC, which the browser routes to the fork. Without it the public RPC is used, throttled.
  const SOURCE = process.env.OMEGA_FORK_UPSTREAM || UPSTREAM;
  const cups = Number(process.env.OMEGA_FORK_CUPS ?? (process.env.OMEGA_FORK_UPSTREAM ? 0 : 60));
  const limit = cups > 0 ? ['--compute-units-per-second', String(cups), '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000'] : ['--no-rate-limit'];
  anvil = spawn(bin, ['--fork-url', SOURCE, ...forkBlockArgs(4663, SOURCE), '--port', String(ANVIL_PORT), '--host', '127.0.0.1', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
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
// The fork reads missing state from the public RPC and can stall on it for minutes: retry reads instead of failing.
const pc = createPublicClient({ transport: http(FORK, { timeout: 120_000, retryCount: 8, retryDelay: 5_000 }) });
await rpc('anvil_setBalance', [ME, '0x56BC75E2D63100000']); // 100 ETH on the fork only
// The anvil test key has an EIP-7702 sweeper delegation on Robinhood Chain that forwards any ETH it receives: clear it
// on the fork so the account behaves like a fresh user's.
await rpc('anvil_setCode', [ME, '0x']);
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
    const screenText = await P?.locator('.x-screen').first().innerText().catch(() => '');
    if (screenText) console.log(`    screen: ${screenText.replace(/\s+/g, ' ').slice(-600)}`);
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
  // The job on screen (a vault withdrawal also makes a second, newer job for the Omega fee).
  const open = (await send('state.get')).data.jobs.filter((j) => !j.job.txHash && !['rejected', 'cancelled', 'expired', 'failed'].includes(j.job.state));
  const id = open.sort((a, b) => a.job.createdAt - b.job.createdAt)[0].job.id;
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

const dash = async (route) => {
  await P.goto(U(`dashboard.html#/${route}`));
  await P.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
};


const NOTES_PASS = 'privacy e2e notes passphrase';
const POOL = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/privacy.json'), 'utf8')).contracts.privacyPoolEth;
const unlockWallet = async () => {
  const s = (await send('state.get')).data;
  if (s.wallet?.locked) assert((await send('wallet.unlock', { password: PASS })).ok, 'wallet unlocked');
};
const tab = async (name) => P.getByRole('radio', { name }).or(P.getByRole('button', { name, exact: true })).first().click();
let depositValue = 0n;

await step('import the anvil test key into the Omega wallet', async () => {
  await P.goto(U('popup.html'));
  await send('onboarding.complete', { choice: 'skip' });
  await send('demo.set', { enabled: false });
  const r = await send('wallet.import', { password: PASS, kind: 'privateKey', secret: KEY });
  assert(r.ok, `wallet imported (${JSON.stringify(r).slice(0, 120)})`);
  return 'ok';
});

await step('make the notes file (sealed with its own passphrase)', async () => {
  await dash('privacy');
  await P.getByTestId('x-notes-new').waitFor({ timeout: 60_000 });
  await P.getByTestId('x-notes-new').fill(NOTES_PASS);
  await P.getByTestId('x-notes-new2').fill(NOTES_PASS);
  await P.getByTestId('x-notes-create').click();
  await P.getByTestId('x-notes-open').waitFor({ timeout: 60_000 });
  await shot(P, '01-notes');
  return 'ok';
});

await step('put 0.01 ETH into the Omega ETH privacy pool, signed by the Omega wallet', async () => {
  await unlockWallet();
  const before = await pc.getBalance({ address: POOL });
  await tab('Put in');
  await P.getByTestId('x-deposit').waitFor({ timeout: 60_000 });
  await P.getByTestId('x-deposit-pool').selectOption({ value: POOL }).catch(() => undefined);
  await P.locator('[data-testid="x-deposit"] input[inputmode="decimal"]').first().fill('0.01');
  await P.getByTestId('x-deposit-review').click();
  const r = await signHere('02-deposit');
  const after = await pc.getBalance({ address: POOL });
  depositValue = after - before;
  assert(depositValue > 0n && depositValue <= 10_000_000_000_000_000n, `pool received the deposit (${depositValue} wei)`);
  return { hash: r.hash, intoPool: depositValue.toString() };
});

await step('emergency exit: ragequit proof made in the extension, verified on chain, money back to the wallet', async () => {
  await unlockWallet();
  // The fork can stall on the public RPC: open the page again until the pools are read.
  for (let i = 0; i < 10; i++) {
    await dash('privacy');
    await P.waitForTimeout(8_000);
    const t = await P.locator('.x-screen').first().innerText().catch(() => '');
    if (!/Could not read the pools/.test(t)) break;
  }
  await P.getByTestId('x-notes-locked').waitFor({ timeout: 30_000 }).then(async () => {
    await P.locator('[data-testid="x-notes-locked"] input[type="password"]').first().fill(NOTES_PASS);
    await P.getByTestId('x-notes-unlock').click();
  }).catch(() => undefined);
  await P.getByTestId('x-notes-open').waitFor({ timeout: 60_000 });
  await tab('Exit');
  const exitBtn = P.locator('[data-testid^="x-exit-"]').first();
  await exitBtn.waitFor({ timeout: 240_000 });
  const walletBefore = await pc.getBalance({ address: ME });
  const t0 = Date.now();
  await exitBtn.click();
  // The proof is made here (proving keys downloaded and pin-checked), then the exit opens as a reviewed job.
  await Promise.race([
    P.waitForSelector('.om-review', { timeout: 600_000 }),
    P.waitForSelector('[data-testid="x-pexit"] .x-note--signal, [data-testid="x-pexit"] [class*="signal"]', { timeout: 600_000 }).then(async (h) => { throw new Error(`exit refused: ${(await h.innerText()).slice(0, 300)}`); }),
  ]);
  const proveMs = Date.now() - t0;
  const r = await signHere('03-exit');
  const walletAfter = await pc.getBalance({ address: ME });
  assert(walletAfter > walletBefore, `wallet got the money back (${walletBefore} → ${walletAfter})`);
  return { hash: r.hash, proveAndBuildMs: proveMs, walletGain: (walletAfter - walletBefore).toString() };
});

results.forwardedRpc = forwarded;
results.pageErrors = errors.slice(0, 20);
results.finishedAt = new Date().toISOString();
writeFileSync(join(shots, 'privacy-fork-results.json'), JSON.stringify(results, null, 2));
const failed = results.steps.filter((s) => !s.ok).length;
console.log(`\n${results.steps.length - failed}/${results.steps.length} steps passed · ${forwarded} RPC calls answered by the fork · results ${join(shots, 'privacy-fork-results.json')}`);
await ctx.close();
server.close();
await stopAnvil(anvil); // waits for anvil to write its RPC cache
process.exit(failed ? 1 : 0);
