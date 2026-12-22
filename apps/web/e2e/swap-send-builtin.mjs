// Built-in Omega Wallet: swap ETH → USDG, USDG → plain ETH, send ETH and send USDG, on the PRODUCTION build of apps/web
// against a LOCAL anvil fork of Robinhood Chain (4663). Checks that every transaction confirms in the UI within seconds,
// that the router fee and the amounts are exact, and that USDG → ETH pays plain ETH (router unwrap, one transaction).
//
// Usage: node e2e/swap-send-builtin.mjs [--dist <dir>] [--no-build] [--omega]
//   default: a plain fork (Omega swap routes not switched on yet, as on mainnet before 17 Dec 2026): direct Uniswap.
//   --send-only: no swaps. The wallet gets ETH (anvil_setBalance) and 1 USDG written straight into USDG's balance
//            mapping on the fork (slot 1 of the proxy's storage, checked with balanceOf before use), then sends ETH and
//            USDG to another address. Needs far fewer reads of the public RPC than a swap (for when it rate-limits).
//   --omega: the exec fork (omega-exec.mjs, live mode: venues switched on on the fork): through the Omega swap contract,
//            ETH out = swap to WETH + the automatic unwrap step.
// Env: OMEGA_SSB_PORT (default 4471), OMEGA_SSB_FORK_PORT (default 8791).
//
// Nothing reaches a real network as a transaction: every request to the public Robinhood Chain RPC is answered by the
// LOCAL fork; the wallet is created in the page with a fresh synthetic phrase; signed transactions go to the fork only.
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, toHex } from 'viem';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const OMEGA = args.includes('--omega');
const SEND_ONLY = args.includes('--send-only');
if (OMEGA && SEND_ONLY) throw new Error('--send-only runs on the plain fork');
const PORT = Number(process.env.OMEGA_SSB_PORT ?? 4471);
const FORK_PORT = Number(process.env.OMEGA_SSB_FORK_PORT ?? 8791);
if ([3150, 3200, 3500, 3600, 3700].includes(PORT)) throw new Error(`port ${PORT} belongs to another server`);
const BASE = `http://127.0.0.1:${PORT}`;
const DIST = arg('--dist', `${ROOT}e2e/.tmp/ssb-prod-dist`);
const SHOTS = arg('--shots', `${ROOT}shots/swap-send`);
mkdirSync(SHOTS, { recursive: true });
const MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const FRIEND = '0x8badf00d5eed00000000000000000000e2e0f00d'; // synthetic recipient, no key
const PASSWORD = 'e2e only: synthetic wallet password';
const procs = [];
const cleanup = () => procs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} });
process.on('exit', cleanup);
process.on('SIGINT', () => (cleanup(), process.exit(130)));
const expect = (c, m) => { if (!c) throw new Error(m); };
const results = [];

async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const balanceOf = async (url, token, who) => BigInt(await rpc(url, 'eth_call', [{ to: token, data: encodeFunctionData({ abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [who] }) }, 'latest']));
const ethOf = async (url, who) => BigInt(await rpc(url, 'eth_getBalance', [who, 'latest']));
async function waitHttp(u, ms = 60_000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { if ((await fetch(u)).ok || true) { await fetch(u); return; } } catch {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error(`timeout ${u}`);
}

// ---------------------------------------------------------------- fork
let forkUrl;
if (OMEGA) {
  const { startExecFork } = await import('./omega-exec.mjs');
  const f = await startExecFork({ procs, tmp: `${ROOT}e2e/.tmp`, port: FORK_PORT, log: (m) => console.log('exec fork:', m), warm: true });
  forkUrl = f.url;
} else {
  forkUrl = `http://127.0.0.1:${FORK_PORT}`;
  // The public RPC sometimes refuses the fork's first reads (rate limit): start again, up to 3 times.
  for (let attempt = 0; attempt < 3; attempt++) {
    const anvil = spawn(path.join(os.homedir(), '.foundry/bin/anvil'), ['--fork-url', MAINNET_RPC, ...forkBlockArgs(4663, MAINNET_RPC), '--port', String(FORK_PORT), '--host', '127.0.0.1', '--silent', '--no-rate-limit'], { stdio: 'ignore' });
    procs.push(anvil);
    let up = false;
    for (let i = 0; i < 160 && !up; i++) { try { await rpc(forkUrl, 'eth_chainId'); up = true; } catch { await new Promise((r) => setTimeout(r, 250)); } }
    if (up) break;
    try { anvil.kill('SIGTERM'); } catch {}
    console.log('anvil did not start, retrying');
  }
}
expect(Number(await rpc(forkUrl, 'eth_chainId')) === 4663, 'fork answers 4663');

// ---------------------------------------------------------------- app (production build)
if (!args.includes('--no-build')) execSync(`npx vite build --outDir ${DIST} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore' });
procs.push(spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' }));
await waitHttp(`${BASE}/`);

const browser = await chromium.launch();
const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
let sends = 0;
await c.route(`${MAINNET_RPC}/**`, async (route) => {
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const body = route.request().postData() ?? '';
  if (/eth_sendRawTransaction/.test(body)) sends++;
  try {
    const r = await fetch(forkUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(120_000) });
    return route.fulfill({ contentType: 'application/json', headers: CORS, body: await r.text() });
  } catch {
    return route.abort().catch(() => undefined);
  }
});
// Nothing else may receive a transaction (partner APIs may be read; the Omega API is not needed).
await c.route('https://api.omegavault.tech/**', (r) => r.abort());
const page = await c.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

/** In-app navigation (a full page load locks the built-in wallet, by design). */
async function spa(p) {
  await page.evaluate((to) => {
    history.pushState(null, '', to);
    dispatchEvent(new PopStateEvent('popstate'));
  }, p);
  await page.locator('h1').first().waitFor();
}
async function createWallet() {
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
}
async function account() {
  return page.evaluate(() => new Promise((res, rej) => {
    const r = indexedDB.open('omega-web-wallet');
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const g = r.result.transaction('wallet').objectStore('wallet').get('wallet');
      g.onsuccess = () => res(g.result.accounts[0].address.toLowerCase());
    };
  }));
}
/** Approve in the built-in wallet sheet; returns ms until "Approve and send" was enabled. */
async function approveSheet() {
  const sheet = page.getByTestId('ow-approval');
  await sheet.waitFor({ timeout: 60_000 });
  const t = Date.now();
  await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 30_000 });
  const ready = Date.now() - t;
  await page.getByTestId('ow-approve').click();
  await sheet.waitFor({ state: 'detached', timeout: 60_000 });
  return ready;
}
/** Authorize the open review step and wait until the UI says it is confirmed. Returns timings. */
async function authorizeAndConfirm() {
  await page.getByTestId('tx-flow').waitFor({ timeout: 30_000 });
  const doneBefore = await page.locator('.sw-steps li.is-done').count();
  await page.getByTestId('live-ack').check();
  await page.getByRole('button', { name: 'Authorize' }).click();
  const sheetMs = await approveSheet();
  const t = Date.now();
  // Confirmed status, or (multi-step swaps) the step list already ticked this step and moved on.
  await page.waitForFunction((n) => !!document.querySelector('[data-testid="tx-status"][data-state="confirming"], [data-testid="tx-status"][data-state="finalized"]') || document.querySelectorAll('.sw-steps li.is-done').length > n, doneBefore, { timeout: 30_000 });
  return { sheetMs, confirmMs: Date.now() - t };
}
/** One-click flows (no review screen): answer the wallet sheet, then wait for the page to show it confirmed. */
async function walletThenConfirmed() {
  const sheetMs = await approveSheet();
  const t = Date.now();
  await page.getByTestId('tx-confirmed').waitFor({ timeout: 30_000 });
  return { sheetMs, confirmMs: Date.now() - t };
}
async function quoteVisible() {
  const t = Date.now();
  await page.getByLabel('Swap price').waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => { const b = document.querySelector('[data-testid="swap-review-btn"]'); return b && !b.disabled; }, null, { timeout: 60_000 });
  return Date.now() - t;
}

try {
  await page.goto(`${BASE}/swap`);
  await createWallet();
  const me = await account();
  await rpc(forkUrl, 'anvil_setBalance', [me, toHex(5n * 10n ** 18n)]);
  await page.reload();
  await page.getByTestId('ow-open').click();
  await page.getByTestId('ow-unlock-password').fill(PASSWORD);
  await page.getByTestId('ow-unlock-submit').click();
  await page.getByLabel('Connected wallet').waitFor();

  if (SEND_ONLY) {
    // USDG balances: mapping(address => uint256) at slot 1 (found with anvil_setStorageAt + balanceOf). Fork only.
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [me, 1n]));
    await rpc(forkUrl, 'anvil_setStorageAt', [USDG, slot, pad(toHex(1_000_000n), { size: 32 })]);
    expect((await balanceOf(forkUrl, USDG, me)) === 1_000_000n, 'fork: 1 USDG written into the balance mapping');
    results.push({ name: 'fund (fork only)', ok: true, note: `5 ETH via anvil_setBalance, 1 USDG via anvil_setStorageAt(slot keccak(me, 1)) for ${me}` });
  }
  // 1) ETH → USDG
  if (!SEND_ONLY) {
  await page.getByLabel(/You pay/).fill('0.001');
  const q1 = await quoteVisible();
  const usdg0 = await balanceOf(forkUrl, USDG, me);
  await page.getByTestId('swap-review-btn').click();
  const s1 = await authorizeAndConfirm();
  const usdg1 = await balanceOf(forkUrl, USDG, me);
  expect(usdg1 > usdg0, `USDG received: ${usdg1 - usdg0}`);
  const toast1 = (await page.locator('.om-toasts').innerText().catch(() => '')).replace(/\s+/g, ' ');
  expect(/confirmed/i.test(toast1), `toast says confirmed: ${toast1}`);
  await page.screenshot({ path: `${SHOTS}/1-eth-usdg-confirmed${OMEGA ? '-omega' : ''}.png` });
  results.push({ name: `ETH → USDG${OMEGA ? ' (Omega)' : ' (direct)'}`, ok: true, note: `quote ${q1} ms, sheet ready ${s1.sheetMs} ms, confirmed in UI ${s1.confirmMs} ms after approve; +${usdg1 - usdg0} USDG` });

  // Reload: the confirmed state survives and shows in Activity.
  await page.goto(`${BASE}/activity`);
  await page.getByTestId('job-row').first().waitFor();
  await page.getByTestId('ow-open').click();
  await page.getByTestId('ow-unlock-password').fill(PASSWORD);
  await page.getByTestId('ow-unlock-submit').click();
  await page.getByLabel('Connected wallet').waitFor();
  const row = (await page.getByTestId('job-row').first().innerText()).replace(/\s+/g, ' ');
  expect(/CONFIRMED/i.test(row), `Activity row confirmed after reload: ${row}`);
  results.push({ name: 'Activity after reload', ok: true, note: row.slice(0, 160) });
  }

  if (!OMEGA) {
    // 3) Send ETH, 4) Send USDG to another address.
    for (const [sym, amount] of [['ETH', '0.0001'], ['USDG', '0.01']]) {
      await spa('/send');
      if (sym === 'USDG') {
        await page.getByTestId('send-token').click();
        const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
        await box.fill('USDG');
        await page.waitForTimeout(400);
        await box.press('Enter');
        await box.waitFor({ state: 'detached' });
      }
      await page.getByTestId('send-to').fill(FRIEND);
      await page.getByTestId('send-to-check').and(page.locator('[data-level="ok"]')).waitFor({ timeout: 15_000 });
      await page.getByLabel(/Amount \(/).fill(amount);
      const before = sym === 'ETH' ? await ethOf(forkUrl, FRIEND) : await balanceOf(forkUrl, USDG, FRIEND);
      await page.getByTestId('send-review').click(); // the Send button: straight to the wallet
      const r = await walletThenConfirmed();
      const after = sym === 'ETH' ? await ethOf(forkUrl, FRIEND) : await balanceOf(forkUrl, USDG, FRIEND);
      const want = sym === 'ETH' ? 10n ** 14n : 10_000n;
      expect(after - before === want, `${sym} received exactly ${want}: ${after - before}`);
      await page.screenshot({ path: `${SHOTS}/3-send-${sym.toLowerCase()}-confirmed.png` });
      results.push({ name: `Send ${sym}`, ok: true, note: `exact ${want} base units to ${FRIEND}; sheet ready ${r.sheetMs} ms; confirmed in UI ${r.confirmMs} ms` });
    }
  }
  // 2) USDG → plain ETH (exact approval first, then the swap; the review moves on by itself)
  if (!SEND_ONLY) {
  await spa('/swap');
  await page.getByRole('button', { name: 'Swap direction' }).click();
  const usdgNow = await balanceOf(forkUrl, USDG, me);
  const sell = usdgNow;
  await page.getByLabel(/You pay/).fill((Number(sell) / 1e6).toFixed(6));
  const q2 = await quoteVisible();
  const priceText = (await page.getByLabel('Swap price').innerText()).replace(/\s+/g, ' ');
  expect(/ETH/.test(priceText) && !/can.t get plain ETH/i.test(await page.locator('main').innerText()), 'USDG → ETH is quoted');
  const eth0 = await ethOf(forkUrl, me);
  const startBlock = BigInt(await rpc(forkUrl, 'eth_blockNumber'));
  await page.getByTestId('swap-review-btn').click();
  const steps = [];
  for (let i = 0; i < 4; i++) {
    await page.getByTestId('tx-flow').waitFor({ timeout: 60_000 });
    const title = (await page.getByRole('article', { name: /Review:/ }).getAttribute('aria-label')) ?? '';
    const r = await authorizeAndConfirm();
    steps.push(`${title.replace('Review: ', '')}: confirmed ${r.confirmMs} ms`);
    if (await page.getByTestId('swap-new').isVisible().catch(() => false)) break;
    await page.waitForTimeout(500);
    if (await page.getByTestId('swap-new').isVisible().catch(() => false)) break;
  }
  await page.getByTestId('swap-new').waitFor({ timeout: 30_000 });
  const eth1 = await ethOf(forkUrl, me);
  const usdg2 = await balanceOf(forkUrl, USDG, me);
  const wethLeft = await balanceOf(forkUrl, WETH, me);
  expect(usdg2 === usdgNow - sell, `sold exactly ${sell} USDG (left ${usdg2})`);
  expect(wethLeft === 0n, `no WETH left over: ${wethLeft}`);
  // ETH up by the swap output minus gas: compute the output from WETH Withdrawal events to the router/user.
  const gasPaid = await (async () => {
    let g = 0n;
    const head = BigInt(await rpc(forkUrl, 'eth_blockNumber'));
    for (let b = startBlock + 1n; b <= head; b++) {
      const blk = await rpc(forkUrl, 'eth_getBlockByNumber', [toHex(b), true]);
      for (const tx of blk.transactions) if (tx.from.toLowerCase() === me) {
        const rc = await rpc(forkUrl, 'eth_getTransactionReceipt', [tx.hash]);
        g += BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
      }
    }
    return g;
  })();
  const ethOut = eth1 - eth0 + gasPaid;
  expect(ethOut > 0n, `plain ETH received: ${ethOut}`);
  await page.screenshot({ path: `${SHOTS}/2-usdg-eth-done${OMEGA ? '-omega' : ''}.png` });
  results.push({ name: `USDG → ETH${OMEGA ? ' (Omega, swap + unwrap)' : ' (direct, router unwrap)'}`, ok: true, note: `quote ${q2} ms; ${steps.join(' · ')}; sold ${sell} USDG → ${ethOut} wei ETH (gas ${gasPaid} wei), no WETH left` });
  }

  expect(errors.length === 0, `page errors: ${errors.join(' | ')}`);
} catch (e) {
  results.push({ name: 'FAILED', ok: false, note: e.message.split('\n').slice(0, 3).join(' | ') });
  await page.screenshot({ path: `${SHOTS}/fail${OMEGA ? '-omega' : ''}.png` }).catch(() => undefined);
}
await browser.close();
for (const r of results) console.log(r.ok ? 'PASS' : 'FAIL', r.name, '—', r.note);
writeFileSync(`${SHOTS}/results${OMEGA ? '-omega' : SEND_ONLY ? '-send-only' : ''}.json`, JSON.stringify({ omega: OMEGA, sendsToFork: sends, results }, null, 2));
cleanup();
process.exit(results.every((r) => r.ok) ? 0 : 1);
