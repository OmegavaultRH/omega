// Full user-journey dress rehearsal with the BUILT-IN Omega Wallet, on the PRODUCTION build of apps/web (`vite build`,
// mode production: the same files app.omegavault.tech serves, reading the real mainnet deployments file), against a
// FRESH local anvil fork of Robinhood Chain mainnet (4663) for every test (the public RPC keeps ~12 min of state).
//
// Usage: node e2e/journey-run.mjs [--only name,name] [--no-build] [--no-shots]
// Env:   OMEGA_JOURNEY_PORT (default 4410, the preview of the production build), OMEGA_JOURNEY_FORK_PORT (default 8781).
//
// Nothing reaches a real network as a transaction:
//  * every request the page sends to the public Robinhood Chain RPC is answered by the LOCAL fork (127.0.0.1 only);
//  * the wallet is the app's own built-in wallet, created in the page with a fresh phrase for this run only (synthetic,
//    never funded on mainnet); its signed transactions go to that LOCAL fork;
//  * a send to any other host (Ethereum RPC, partner APIs) is aborted. Partner quote APIs (Across / Relay / KyberSwap /
//    ParaSwap) and the Omega API may be read, as the live app does; nothing is submitted to them.
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { startExecFork, warmRoutes, WETH, USDG } from './omega-exec.mjs';
import { journeyTests, JOURNEY_TOUCH, journeyPreload, shimmed } from './journey-builtin.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = `${ROOT}e2e/.tmp`;
const SHOTS = `${ROOT}shots/journey`;
mkdirSync(TMP, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
const PORT = Number(process.env.OMEGA_JOURNEY_PORT ?? 4410);
const FORK_PORT = Number(process.env.OMEGA_JOURNEY_FORK_PORT ?? 8781);
if ([3150, 3200, 3500, 3600, 3700].includes(PORT)) throw new Error(`port ${PORT} belongs to another server`);
const BASE = `http://127.0.0.1:${PORT}`;
process.env.__JOURNEY_TMP = TMP;
const OUT = `${TMP}/journey-prod-dist-${PORT}`;
const MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const noShots = args.includes('--no-shots');

const procs = [];
const cleanup = () => procs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} });
process.on('exit', cleanup);
process.on('SIGINT', () => (cleanup(), process.exit(130)));

async function waitHttp(url, ms = 60_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout waiting for ${url}`);
}
const portFree = (p) => new Promise((res) => { const s = createServer().once('error', () => res(false)).once('listening', () => s.close(() => res(true))).listen(p, '127.0.0.1'); });

const SEND = /"method"\s*:\s*"eth_send(Raw)?Transaction"/;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };

/**
 * Browser context whose Robinhood Chain RPC is the LOCAL fork. `hooks.onSend(rawTxHex)` may return 'abort' (the request
 * fails before the fork sees it) or 'drop-response' (the fork gets it, the page sees a network error) for failure tests.
 */
async function ctx(browser, { forkRpc, viewport = { width: 1440, height: 900 }, hooks = {} }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(forkRpc)) throw new Error('refusing a non-local fork RPC');
  const c = await browser.newContext({ viewport, acceptDownloads: true });
  const rpcLog = [];
  const sends = [];
  await c.route(`${MAINNET_RPC}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const post = route.request().postData() ?? '';
    let body;
    try {
      body = JSON.parse(post || 'null');
    } catch {}
    const calls = Array.isArray(body) ? body : body ? [body] : [];
    calls.forEach((x) => rpcLog.push(x.method));
    const raw = calls.find((x) => x.method === 'eth_sendRawTransaction');
    let after = null;
    if (raw) {
      sends.push(raw.params?.[0]);
      const h = hooks.onSend ? await hooks.onSend(raw.params?.[0]) : null;
      if (h === 'abort') return route.abort('connectionfailed');
      if (h === 'drop-response') after = 'abort';
    }
    if (calls.some((x) => x.method === 'eth_sendTransaction')) return route.abort();
    try {
      const r = await fetch(forkRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: post, signal: AbortSignal.timeout(120_000) });
      const text = await r.text();
      if (after === 'abort') return route.abort('connectionreset');
      return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: text });
    } catch {
      return route.abort().catch(() => undefined);
    }
  });
  // Belt and braces: no transaction may leave for any other host (Ethereum RPC, partner APIs, anything).
  await c.route((u) => !u.href.startsWith(MAINNET_RPC) && !u.href.startsWith(BASE), async (route) => {
    if (SEND.test(route.request().postData() ?? '')) return route.abort();
    return route.continue();
  });
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(`${m.type()}: ${m.text().slice(0, 400)}`); });
  page.__consoleErrors = consoleErrors;
  return { c, page, errors, rpcLog, sends };
}

async function tallShot(page, path) {
  const h = await page.evaluate(() => Math.min(2600, Math.max(900, document.documentElement.scrollHeight)));
  await page.setViewportSize({ width: 1440, height: h });
  await page.waitForTimeout(300);
  await page.screenshot({ path });
  await page.setViewportSize({ width: 1440, height: 900 });
}

// ---- build (production mode) + preview ----
if (!args.includes('--no-build')) {
  console.log('production build…');
  execSync(`npx vite build --outDir ${OUT} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore' });
}
{
  const html = readFileSync(`${OUT}/index.html`, 'utf8');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
  if (!csp || /127\.0\.0\.1|localhost/.test(csp)) throw new Error('the journey build is not a production build (its CSP allows local endpoints)');
}
if (!(await portFree(PORT))) throw new Error(`port ${PORT} is in use`);
procs.push(spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', OUT, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' }));
await waitHttp(`${BASE}/`);

const results = [];
const browser = await chromium.launch();
for (const [name, t] of Object.entries(journeyTests)) {
  if (only && !only.includes(name)) continue;
  const forkProcs = [];
  const t0 = Date.now();
  let fork = null;
  let lastPage = null;
  let envRef = null;
  try {
    for (let i = 0; i < 40 && !(await portFree(FORK_PORT)); i++) await new Promise((r) => setTimeout(r, 250));
    // The public RPC rate-limits (429, resets after 60 s): wait until it answers before forking.
    for (let i = 0; i < 20; i++) {
      const j = await fetch(MAINNET_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) }).then((r) => r.json()).catch(() => ({ error: 'unreachable' }));
      if (j.result) break;
      console.log(`[${name}] public RPC busy (${JSON.stringify(j.error).slice(0, 80)}), waiting 30 s`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
    fork = await startExecFork({ procs: forkProcs, tmp: TMP, port: FORK_PORT, log: (m) => console.log(`[${name}] fork:`, m.slice(0, 220)), warm: false, touch: JOURNEY_TOUCH, preload: journeyPreload });
    // Route warm-up (minutes) runs in the background while the test creates its wallet; swap steps await env.warmed.
    const t1 = Date.now();
    const warmed = t.warm ? warmRoutes(fork.url, [[WETH, USDG], [USDG, WETH], ...(fork.v4Token ? [[WETH, fork.v4Token.address]] : [])]).catch((e) => console.log(`[${name}] warm-up failed: ${e.message.slice(0, 160)}`)).then(() => console.log(`[${name}] warmed route reads in ${Math.round((Date.now() - t1) / 1000)} s`)) : Promise.resolve();
    const env = (envRef = { warmed, ctx: async (b, o = {}) => { const x = await ctx(b, { ...o, forkRpc: fork.url }); lastPage = x.page; return x; }, fork, base: BASE, results, noShots, shots: SHOTS, tallShot, tmp: TMP, name });
    await t.run(browser, env);
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log('PASS', name, Date.now() - t0, 'ms');
  } catch (e) {
    if (lastPage) {
      await lastPage.screenshot({ path: `${SHOTS}/FAIL-${name}.png`, fullPage: true }).catch(() => undefined);
      const main = await lastPage.locator('main').innerText({ timeout: 5000 }).catch(() => '');
      writeFileSync(`${SHOTS}/FAIL-${name}.txt`, `${e.stack}\n\nCONSOLE:\n${(lastPage.__consoleErrors ?? []).slice(-40).join('\n')}\n\n${main}`);
    }
    results.push({ name, ok: false, ms: Date.now() - t0, note: `${e.message.split('\n')[0].slice(0, 1200)}${envRef?.notes?.length ? ` || steps that passed: ${envRef.notes.join(' | ')}` : ''}` });
    console.log('FAIL', name, e.message.split('\n').slice(0, 3).join(' | '));
  } finally {
    if (shimmed.length) results.push({ name: `${name}:fork-shim`, ok: true, note: `stale-fork slots copied from the current mainnet state (see answerSheet): ${shimmed.splice(0).join(', ')}` });
    forkProcs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} });
  }
}
await browser.close();
cleanup();
writeFileSync(`${SHOTS}/journey-results.json`, JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok && !r.name.includes(':'));
console.log(`\n${results.filter((r) => !r.name.includes(':')).length - failed.length}/${results.filter((r) => !r.name.includes(':')).length} ok`);
for (const r of results.filter((x) => x.note)) console.log('-', r.name, r.ok ? '' : 'FAILED', r.note.slice(0, 1500));
process.exit(failed.length ? 1 : 0);
