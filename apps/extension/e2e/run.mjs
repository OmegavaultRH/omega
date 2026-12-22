#!/usr/bin/env node
/**
 * End-to-end run against the REAL unpacked extension in Playwright's Chromium (new headless mode supports
 * extensions). Builds the e2e flavour, serves local stand-ins for the web app handoff and a dApp, then walks the
 * product and records screenshots, a navigation video, assertions and timing to shots/.
 *   node e2e/run.mjs            (network needed for live read-only RPC; steps that need it degrade and say so)
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startServer } from './server.mjs';
import { syntheticChain, TOKENS as SYN_TOKENS } from '../../web/e2e/anytoken-chain.mjs';
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseAbiParameters, bytesToHex, toFunctionSelector } from 'viem';
import { PairingApprover, stealthKeysFromSecrets, viewerOf } from '@omega/crypto';
import { startRelay } from './wc-relay.mjs';
import { WC_E2E_PROJECT_ID, wcFlow } from './wc-flow.mjs';

const root = resolve(import.meta.dirname, '..');
// Env overrides let a second run (another agent, CI) use its own port, build dir and output dir.
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4317);
const dist = process.env.OMEGA_EXT_DIST ? resolve(root, process.env.OMEGA_EXT_DIST) : join(root, 'dist');
const shots = process.env.OMEGA_EXT_E2E_SHOTS ? resolve(root, process.env.OMEGA_EXT_E2E_SHOTS) : join(root, 'shots');
const videoTmp = join(shots, '.video');
const WATCH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'; // WETH contract on 4663: public contract, holds ETH, no individual's wallet (engineering rule 9)
// The Omega swap check refuses a recipient that is a contract on the route (WETH is one), so the swap review watches
// another public contract that holds ETH and is not on any route: the Relay depository on 4663.
const SWAP_WATCH = '0x4cD00E387622C35bDDB9b4c962C136462338BC31';
const DEVICE_PASS = 'e2e device passphrase 2026';
const KIT_PASS = 'e2e recovery kit passphrase!';
const NOTES_PASS = 'e2e notes file passphrase';
// Local WalletConnect relay (e2e/wc-relay.mjs); the build gets a synthetic project id so the client is bundled.
const WC_RELAY_PORT = Number(process.env.OMEGA_WC_RELAY_PORT ?? PORT + 2);
const WC_RELAY_URL = `ws://127.0.0.1:${WC_RELAY_PORT}`;

if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist, VITE_WALLETCONNECT_PROJECT_ID: WC_E2E_PROJECT_ID, OMEGA_WC_RELAY_URL: WC_RELAY_URL } });
}
mkdirSync(shots, { recursive: true });
rmSync(videoTmp, { recursive: true, force: true });

const results = { startedAt: new Date().toISOString(), chromium: '', steps: [], perf: {}, notes: [] };
const step = async (name, fn) => {
  const t = performance.now();
  try {
    const detail = await fn();
    results.steps.push({ name, ok: true, ms: Math.round(performance.now() - t), ...(detail ? { detail } : {}) });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  } catch (e) {
    results.steps.push({ name, ok: false, ms: Math.round(performance.now() - t), error: String(e?.message ?? e).split('\n')[0] });
    console.log(`  ✗ ${name} — ${String(e?.message ?? e).split('\n')[0]}`);
    await globalThis.__failShot?.(results.steps.length).catch(() => undefined);
  }
};
const assert = (c, m) => {
  if (!c) throw new Error(`assertion failed: ${m}`);
};

const server = await startServer(PORT);
const relay = startRelay(WC_RELAY_PORT);
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  viewport: { width: 380, height: 600 },
  recordVideo: { dir: videoTmp, size: { width: 380, height: 600 } },
  acceptDownloads: true,
});
results.chromium = ctx.browser()?.version() ?? 'persistent context';
// OMEGA_FORK_RPC=http://127.0.0.1:<port> (an anvil fork of 4663): every request to the public 4663 RPC, from pages and
// the service worker, is answered by the fork instead (the public endpoint rate-limits long runs). Steps that install
// their own synthetic answers still take precedence (Playwright uses the newest matching route first).
if (process.env.OMEGA_FORK_RPC) {
  const FORK = process.env.OMEGA_FORK_RPC;
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
  await ctx.route('https://rpc.mainnet.chain.robinhood.com/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    try {
      const body = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' }).then((r) => r.text());
      return await route.fulfill({ contentType: 'application/json', headers: cors, body });
    } catch (e) {
      return route.fulfill({ status: 504, headers: cors, body: String(e?.message ?? e) }).catch(() => undefined);
    }
  });
  results.notes.push(`4663 RPC answered by the fork at ${FORK}`);
}
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const U = (p) => `chrome-extension://${extId}/${p}`;
console.log(`extension ${extId}`);
const errors = [];
const watchErrors = (p, tag) => {
  p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  p.on('console', (m) => m.type() === 'error' && errors.push(`${tag} console: ${m.text().slice(0, 200)}`));
};
const shot = (p, name) => p.screenshot({ path: join(shots, `${name}.png`) });
const interactive = (p) => p.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 }).then(() => p.evaluate(() => Math.round(performance.getEntriesByName('omega:interactive')[0].startTime)));
const send = (p, type, payload = {}, id) => p.evaluate(([type, payload, id]) => chrome.runtime.sendMessage({ v: 1, id: id ?? `e2e_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload, id]);
const palette = async (p, q) => {
  await p.keyboard.press('Control+k');
  await p.waitForSelector('[role="dialog"] input, dialog[open] input', { timeout: 3000 });
  await p.keyboard.type(q, { delay: 15 });
  await p.keyboard.press('Enter');
};

// Close the onboarding tab that onInstalled opens; keep it for a full-page shot first.
const onbTab = await ctx.waitForEvent('page', { timeout: 5000 }).catch(() => ctx.pages().find((p) => p.url().includes('onboarding.html')));

const P = await ctx.newPage();
globalThis.__failShot = (n) => P.screenshot({ path: join(shots, `FAIL-${String(n).padStart(2, '0')}.png`) });
watchErrors(P, 'popup');

await step('cold popup open (fresh profile) → interactive', async () => {
  await P.goto(U('popup.html'));
  const t = await interactive(P);
  results.perf.coldFirstOpenMs = t;
  return `${t} ms`;
});

await step('onboarding: reveal (≤1.5 s, skippable) and limits', async () => {
  await P.reload();
  await P.waitForSelector('.x-reveal', { timeout: 3000 });
  await P.waitForTimeout(450);
  await shot(P, '01-onboarding-reveal');
  await P.keyboard.press('Escape');
  await P.waitForSelector('#onb-limits');
  await shot(P, '02-onboarding');
});

await step('onboarding: three choices → Explore demo', async () => {
  await P.getByRole('button', { name: /Continue/ }).click();
  await P.waitForSelector('#onb-choose');
  await shot(P, '03-onboarding-choices');
  await P.getByRole('button', { name: /Explore the demo/ }).click();
  await P.waitForSelector('.x-home');
  await P.waitForTimeout(400);
  await shot(P, '04-home-demo-risk');
  const stamp = await P.locator('.om-stamp--demo').count();
  assert(stamp > 0, 'demo numbers are stamped');
  return `${stamp} DEMO stamps`;
});

await step('risk alert: primary action → Security finding ①', async () => {
  await P.getByTestId('home-alert-risk').click();
  await P.waitForSelector('.om-finding');
  await shot(P, '05-risk-alert');
  await P.keyboard.press('Escape');
});

await step('command palette (Ctrl+K) → Settings, demo off', async () => {
  await P.keyboard.press('Control+k');
  await P.waitForTimeout(200);
  await P.keyboard.type('sett', { delay: 20 });
  await shot(P, '06-command-palette');
  await P.keyboard.press('Enter');
  await P.waitForSelector('text=About this build');
  await P.getByRole('switch', { name: /demo/i }).or(P.getByRole('checkbox', { name: /demo/i })).first().click();
  await P.waitForTimeout(200);
  const s = await send(P, 'state.get');
  assert(s.ok && s.data.profile.demo === false, 'demo disabled');
});

await step('watch address (checksum validated) → live read-only home', async () => {
  await palette(P, 'watch');
  await P.waitForSelector('#onb-watch');
  const input = P.getByLabel('Address', { exact: true });
  await input.fill(WATCH.replace('0Bd7D308', '0bD7d308')); // wrong mixed-case checksum
  const bad = await P.locator('.om-field__error').count();
  await input.fill(WATCH);
  await P.getByLabel(/Label/).fill('WETH contract');
  await shot(P, '07-watch');
  await P.getByRole('button', { name: 'Watch address' }).click();
  await P.waitForSelector('.x-home');
  await P.waitForFunction(() => /Updated/.test(document.querySelector('[data-testid="home-balance"]')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => results.notes.push('live balance did not load within 20 s'));
  await P.waitForTimeout(300);
  await shot(P, '08-home-watch-live');
  assert(bad > 0, 'mis-checksummed address rejected');
  return (await P.getByTestId('home-balance').innerText()).replace(/\s+/g, ' ').slice(0, 120);
});

let jobId = '';
await step('swap: live price through the Omega swap router on 4663 (W key)', async () => {
  await P.keyboard.press('w');
  await P.waitForSelector('text=Best price');
  await P.waitForSelector('text=You get at least', { timeout: 25_000 });
  await P.getByTestId('x-via-omega').waitFor({ timeout: 25_000 });
  await P.waitForTimeout(300);
  await shot(P, '09-swap-quote');
  await P.getByRole('button', { name: /^To:/ }).click();
  await P.waitForSelector('.om-ap__opt');
  await P.waitForTimeout(250);
  await shot(P, '09b-asset-picker');
  const opts = await P.locator('.om-ap__opt').count();
  await P.getByTestId('x-token-option-0x5fc5360d0400a0fd4f2af552add042d716f1d168').locator('.om-ap__sym').click();
  assert(opts >= 1, 'asset picker lists registry tokens');
  // Average-price check (red team round 4): the live WETH/USDG pool keeps 30 minutes of price history.
  await P.getByTestId('x-via-omega').waitFor({ timeout: 25_000 });
  await P.waitForFunction(() => /Average price \(30 min\)\s*(At the|[\d.]+% (worse|better) for you than the) 30-minute average/.test(document.querySelector('.x-screen')?.textContent?.replace(/\s+/g, ' ') ?? ''), null, { timeout: 20_000 });
  const rec = (await P.locator('[aria-label="Price details"]').first().innerText()).replace(/\s+/g, ' ');
  assert(/Omega fee\s*0\.\d+%/.test(rec), `Omega fee shown (${rec.slice(0, 200)})`);
  return `${rec.slice(0, 160)} · ${rec.match(/Average price \(30 min\)[^·]*?average/)?.[0] ?? ''}`;
});

await step('review: swap through the Omega swap router, stable TxReview with every field, then Authorize → handoff', async () => {
  await send(P, 'watch.set', { address: SWAP_WATCH, label: 'Relay depository' });
  await P.getByTestId('x-via-omega').waitFor({ timeout: 25_000 });
  await P.getByTestId('x-swap-review-omega').click();
  await P.waitForSelector('.om-review', { timeout: 30_000 });
  await P.waitForTimeout(250);
  await shot(P, '10-review');
  const missing = await P.locator('.om-missing').count();
  assert(missing === 0, `no missing review fields (${missing})`);
  assert(await P.getByText('Average price (30 min)').count(), 'review shows the 30-minute average-price row');
  const rv = (await P.locator('.om-review').innerText()).replace(/\s+/g, ' ');
  assert(rv.includes('Omega swap contract') && rv.includes('Independent check of the whole transaction') && !rv.includes('✗'), `review names the Omega swap contract and every calldata check passed (${rv.slice(0, 200)})`);
  assert(/0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b/i.test(JSON.stringify((await send(P, 'state.get')).data.jobs[0].job.material)), 'the job calls the live Omega swap router');
  const s = await send(P, 'state.get');
  jobId = s.data.jobs[0].job.id;
  await P.getByRole('button', { name: 'Authorize' }).click();
  // Sign sheet: the watched address is not in the built-in wallet, so only "My other wallet" (web handoff) can sign.
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible' });
  assert(await P.getByTestId('sign-wallet').isDisabled(), 'built-in wallet cannot sign for a watched address');
  const tabP = ctx.waitForEvent('page');
  await P.getByTestId('sign-web').click();
  const web = await tabP;
  watchErrors(web, 'handoff');
  await web.waitForFunction(() => document.title.startsWith('reported:') || document.title.startsWith('refused:'), null, { timeout: 15_000 });
  const title = await web.title();
  await web.setViewportSize({ width: 760, height: 600 });
  await shot(web, '11-handoff-web-app-stub');
  assert(title === 'reported:submitted', `web app reported (${title})`);
  results.handoffUrl = web.url();
  results.reportedHash = await web.evaluate(() => window.__hash);
  await web.close();
  return title;
});

await step('activity: job submitted, hatched (pending), not final', async () => {
  await P.bringToFront();
  await P.keyboard.press('Escape');
  await palette(P, 'activ');
  await P.waitForSelector('.om-tape, .x-jobs');
  await P.waitForTimeout(250);
  await shot(P, '12-activity-pending');
  const s = await send(P, 'state.get');
  const j = s.data.jobs.find((x) => x.job.id === jobId);
  assert(j.job.state === 'submitted' && j.job.txHash === results.reportedHash, 'submitted with the reported hash');
});

await step('kill the service worker (CDP ServiceWorker.stopAllWorkers) → state resumes, nothing re-signed', async () => {
  await sw.evaluate(() => { globalThis.__e2eMarker = 'before-kill'; });
  const cdp = await ctx.newCDPSession(P);
  const status = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (e) => e.versions.filter((v) => v.scriptURL.includes(extId)).forEach((v) => status.push(v.runningStatus)));
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await P.waitForTimeout(800);
  await P.reload(); // popup closed and re-opened
  await interactive(P);
  const sw2 = ctx.serviceWorkers().find((w) => w.url().includes(extId));
  const marker = sw2 ? await sw2.evaluate(() => globalThis.__e2eMarker ?? 'gone') : 'no-worker';
  assert(marker === 'gone', `worker memory was wiped (marker=${marker})`);
  sw = sw2;
  const s = await send(P, 'state.get');
  const j = s.data.jobs.find((x) => x.job.id === jobId);
  assert(j.job.state === 'submitted' && j.job.txHash === results.reportedHash, 'job resumed with the same hash');
  // web app tab reloads the handoff: refused, so the wallet is never asked again
  const again = await ctx.newPage();
  await again.goto(results.handoffUrl.replace('/handoff#', '/handoff?auto=0#'));
  await again.waitForFunction(() => document.title.startsWith('refused:') || window.__got, null, { timeout: 10_000 });
  const t = await again.title();
  await again.close();
  assert(t === 'refused:conflict', `second handoff.get refused (${t})`);
  // the popup cannot mint a new handoff for the submitted job
  const h = await send(P, 'jobs.handoff', { jobId });
  assert(!h.ok && h.error.code === 'conflict', 'no new handoff');
  // read-only poll after restart keeps it pending (synthetic hash is not on chain)
  const left = await sw.evaluate(() => globalThis.__omegaPollNow());
  const alarms = await sw.evaluate(() => chrome.alarms.getAll().then((a) => a.map((x) => x.name)));
  assert(alarms.includes('omega.poll'), 'poll alarm re-armed');
  await send(P, 'watch.set', { address: WATCH, label: 'WETH contract' });
  return { statusTransitions: [...new Set(status)], pendingAfterPoll: left, alarms };
});

await step('request-id ledger survives the restart (replayed id is not executed twice)', async () => {
  const id = 'e2e_ledger_000001';
  const a = await send(P, 'missions.mark', { missionId: 'know-your-balances', stepId: 'explorer-link' }, id);
  const cdp = await ctx.newCDPSession(P);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await P.waitForTimeout(500);
  const b = await send(P, 'missions.mark', { missionId: 'know-your-balances', stepId: 'explorer-link' }, id);
  const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));
  assert(canon(a) === canon(b), `identical replayed response ${JSON.stringify(a).slice(0, 200)} vs ${JSON.stringify(b).slice(0, 200)}`);
  sw = ctx.serviceWorkers().find((w) => w.url().includes(extId)) ?? sw;
  return 'replayed id answered from the session ledger after the worker restart';
});

// Synthetic chain answers for the public 4663 RPC (synthetic addresses only), used by the any-token and token-picture steps.
function syntheticRpc() {
  const chain = syntheticChain({ user: WATCH.toLowerCase() });
  const RPC = 'https://rpc.mainnet.chain.robinhood.com/**';
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
  const handler = async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    let body = null;
    try {
      body = JSON.parse(route.request().postData() ?? 'null');
    } catch {}
    const res = Array.isArray(body) ? body.map((x) => adapterAnswer(x) ?? chain.answer(x)) : (adapterAnswer(body ?? {}) ?? chain.answer(body ?? {}));
    await route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify(res) });
  };
  // The Omega swap contract IS deployed on 4663 (deployments file), but its venues wait out the public 2-day timelock:
  // answer its isVenue / venueEta reads with that real state (not switched on; v3 router opens at its on-chain eta).
  // The active Omega swap contract is the swap router (swaprouter.json); this synthetic chain plays it with its venues
  // still in their public wait, so the "before it opens" path stays covered.
  const ADAPTER_4663 = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/swaprouter.json'), 'utf8')).contracts.swapRouter.toLowerCase();
  const VENUE_ETA = 1797528443n; // venueEta(SwapRouter02) read on 4663: 17 Dec 2026 17:27:23 UTC
  const adapterAnswer = (req) => {
    if (req?.method !== 'eth_call' || String(req.params?.[0]?.to ?? '').toLowerCase() !== ADAPTER_4663) return null;
    const sel = String(req.params[0].data ?? req.params[0].input ?? '').slice(0, 10);
    if (sel === toFunctionSelector('function isVenue(address,uint8)')) return { jsonrpc: '2.0', id: req.id, result: encodeAbiParameters([{ type: 'bool' }], [false]) };
    if (sel === toFunctionSelector('function venueEta(address)')) return { jsonrpc: '2.0', id: req.id, result: encodeAbiParameters([{ type: 'uint64' }], [VENUE_ETA]) };
    return null;
  };
  return { chain, RPC, handler };
}

// Any token on a fully synthetic chain (synthetic addresses; the public RPC is answered locally for this step only).
// The extension finds and checks the token and shows a price; it never signs this flow — it opens the website.
await step('swap: any token (synthetic chain) → token check → continue on the website, nothing signed here', async () => {
  const { chain, RPC, handler } = syntheticRpc();
  await ctx.route(RPC, handler);
  // viem caches the latest block number for ~4 s; let the cached real head expire so every read is synthetic.
  await P.waitForTimeout(4_500);
  const NEWT = SYN_TOKENS.NEWT.address;
  const TRAP = SYN_TOKENS.TRAP.address;
  let at = 0;
  try {
    await P.bringToFront();
    await P.keyboard.press('Escape');
    await P.keyboard.press('w');
    at = 1; await P.waitForSelector('text=Best price');
    const before = (await send(P, 'state.get')).data.jobs.length;
    await P.getByTestId('x-swap-out').click();
    const box = P.getByTestId('x-token-search');
    await box.fill(NEWT);
    await P.getByTestId(`x-token-option-${NEWT}`).waitFor({ timeout: 30_000 }).catch(async (e) => {
      throw new Error(`option not shown: status="${await P.locator('.x-anytok .x-fine').innerText().catch(() => '?')}" rpcCalls=${chain.calls.length} ${chain.calls.slice(0, 6).join(' ')} (${e.message.split('\n')[0]})`);
    });
    assert((await P.locator(`[data-testid="x-token-option-${NEWT}"] svg[data-identicon="${NEWT}"]`).count()) === 1, 'identicon from the address');
    await box.press('Enter');
    at = 2; await box.waitFor({ state: 'detached' });
    at = 3; await P.locator(`[data-testid="x-risk-${NEWT}"][data-level="high"]`).waitFor({ timeout: 30_000 });
    at = 4; await P.getByText('You get at least').first().waitFor({ timeout: 30_000 });
    at = 5; await P.getByText('No Omega fee on this route').first().waitFor();
    at = 5.5; await P.getByText('Swaps through Omega open 17 Dec 2026, 17:27 UTC').first().waitFor();
    const btn = P.getByTestId('x-swap-web');
    assert(await btn.isDisabled(), 'continue disabled until the high-risk checkbox');
    await P.getByTestId('x-risk-ack').check();
    await shot(P, '09c-swap-any-token');
    const tabP = ctx.waitForEvent('page');
    await btn.click();
    const web = await tabP;
    await web.waitForLoadState('domcontentloaded');
    const u = new URL(web.url());
    assert(u.origin === `http://127.0.0.1:${PORT}` && u.pathname === '/swap', `opens the website swap page (${web.url()})`);
    assert(u.searchParams.get('in') === 'ETH' && u.searchParams.get('out') === NEWT && u.searchParams.get('amount') === '0.01', `link carries tokens and amount (${u.search})`);
    await web.close();
    const after = (await send(P, 'state.get')).data.jobs.length;
    assert(after === before, 'no job created: nothing is signed in the extension for this flow');
    // A token that cannot be sold is blocked.
    await P.getByTestId('x-swap-out').click();
    await box.fill(TRAP);
    at = 6; await P.getByTestId(`x-token-option-${TRAP}`).waitFor({ timeout: 30_000 });
    await box.press('Enter');
    at = 7; await box.waitFor({ state: 'detached' });
    at = 8; await P.locator(`[data-testid="x-risk-${TRAP}"][data-level="blocked"]`).waitFor({ timeout: 30_000 });
    assert(await btn.isDisabled(), 'continue disabled for a blocked token');
    await shot(P, '09d-swap-any-token-blocked');
    return `link ${u.search}; jobs before/after ${before}/${after}; synthetic RPC calls ${chain.calls.length}`;
  } catch (e) {
    await shot(P, '09x-swap-any-token-failure');
    throw new Error(`at wait #${at}: ${e.message.split('\n')[0]} | rpc ${chain.calls.length} | ${chain.calls.filter((c) => c.startsWith('eth_getLogs') || c.startsWith('eth_getBlockBy')).join(' || ')}`);
  } finally {
    await ctx.unroute(RPC, handler);
  }
});

// ---------------------------------------------------------------------------------------------------- token pictures
// Creator pictures come only from the Omega API (`GET /v1/token-logo/:chain/:address`). This harness intercepts every
// such request: the creator sample PNG for NEWT, a 409 look-alike answer ("resembles USDG") for TRAP, 404 otherwise.
const TL_SHOTS = join(shots, 'token-logos');
mkdirSync(TL_SHOTS, { recursive: true });
const CREATOR_PNG = readFileSync(resolve(root, '../../packages/tokens/fixtures/creator-sample.png'));
const logoRequests = [];
const logoRoute = async (route) => {
  const req = route.request();
  const m = /\/v1\/token-logo\/(\d+)\/(0x[0-9a-fA-F]{40})$/.exec(new URL(req.url()).pathname);
  logoRequests.push({ url: req.url(), cookie: (await req.allHeaders())['cookie'] ?? null });
  const cors = { 'access-control-allow-origin': '*' };
  const addr = m?.[2]?.toLowerCase();
  if (addr === SYN_TOKENS.NEWT.address) return route.fulfill({ status: 200, contentType: 'image/png', headers: cors, body: CREATOR_PNG });
  if (addr === SYN_TOKENS.TRAP.address) return route.fulfill({ status: 409, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: 'lookalike', message: 'This picture looks like a verified token.', details: { resembles: 'USDG' } } }) });
  return route.fulfill({ status: 404, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: 'not_found', message: 'No creator picture.' } }) });
};
await ctx.route('**/v1/token-logo/**', logoRoute);
// Every image request any page makes: only the extension's own files (or data: URLs, which make no request).
const imageRequests = [];
ctx.on('request', (r) => { if (r.resourceType() === 'image') imageRequests.push(r.url()); });
const setTheme = async (p, theme) => {
  await send(P, 'settings.update', { theme });
  await p.waitForFunction((t) => document.documentElement.dataset.theme === t, theme, { timeout: 5000 }).catch(() => p.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme));
  await p.waitForTimeout(250);
};
/** Every <img> on the page: loaded (naturalWidth > 0) and from this extension or a data: URL. */
const imagesOk = (p) =>
  p.evaluate((origin) => {
    const imgs = [...document.querySelectorAll('img')];
    const res = performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'img').map((e) => e.name);
    return { count: imgs.length, broken: imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src.slice(0, 80)), foreign: [...imgs.map((i) => i.src), ...res].filter((u) => !u.startsWith(origin) && !u.startsWith('data:image/png;base64,')).map((u) => u.slice(0, 80)) };
  }, `chrome-extension://${extId}/`);
const logoShot = (p, name) => p.screenshot({ path: join(TL_SHOTS, `${name}.png`) });

await step('token pictures: verified logos from the extension, creator picture via the Omega API (tagged), look-alike warning; picker and home in light and dark', async () => {
  const { RPC, handler } = syntheticRpc();
  await ctx.route(RPC, handler);
  const NEWT = SYN_TOKENS.NEWT.address;
  const TRAP = SYN_TOKENS.TRAP.address;
  const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
  const opt = (a) => `[data-testid="x-token-option-${a}"]`;
  try {
    await P.bringToFront();
    await P.reload(); // fresh page: no creator answer cached from the earlier any-token step
    await interactive(P);
    await P.waitForTimeout(4_500); // viem's cached real block head expires; discovery reads the synthetic chain
    await P.keyboard.press('w');
    await P.waitForSelector('text=Best price');
    // TRAP has no recent pool (not discovered): paste its address once, so the picker lists it next to NEWT.
    await P.getByTestId('x-swap-out').click();
    await P.getByTestId('x-token-search').fill(TRAP);
    await P.locator(`${opt(TRAP)} [data-token-icon="lookalike"]`).waitFor({ timeout: 30_000 });
    await P.getByTestId('x-token-search').press('Enter');
    await P.getByTestId('x-token-search').waitFor({ state: 'detached' });
    await P.getByTestId('x-swap-out').locator('[data-token-icon="lookalike"]').waitFor();
    await P.getByTestId('x-swap-out').click();
    await P.locator(`${opt(NEWT)} [data-token-icon="creator"]`).waitFor({ timeout: 30_000 });
    await P.locator(`${opt(TRAP)} [data-token-icon="lookalike"]`).waitFor({ timeout: 15_000 });
    await P.locator(`${opt(USDG)} [data-token-icon="verified"] img`).waitFor();
    await P.waitForFunction((sel) => [...document.querySelectorAll(sel)].every((i) => i.complete && i.naturalWidth > 0), '.om-ap__opt img');
    const usdg = await P.locator(`${opt(USDG)} [data-token-icon="verified"] img`).evaluate((i) => ({ src: i.src, w: i.naturalWidth }));
    assert(usdg.w > 0 && usdg.src.startsWith(`chrome-extension://${extId}/token-logos/`), `verified USDG logo from the extension (${usdg.src} ${usdg.w})`);
    const creatorTag = await P.locator(`${opt(NEWT)} [data-token-logo-tag="creator"]`).innerText();
    assert(creatorTag === 'from the creator · not verified', `creator tag (${creatorTag})`);
    const newtImg = await P.locator(`${opt(NEWT)} [data-token-icon="creator"] img`).evaluate((i) => ({ src: i.src.slice(0, 22), w: i.naturalWidth }));
    assert(newtImg.src === 'data:image/png;base64,' && newtImg.w > 0, `creator picture shown from a data: URL (${JSON.stringify(newtImg)})`);
    const warn = await P.locator(`${opt(TRAP)} [data-token-logo-tag="lookalike"]`).innerText();
    assert(/looks like USDG/.test(warn), `look-alike tag (${warn})`);
    assert((await P.locator(`${opt(TRAP)} [data-token-icon="lookalike"] img`).count()) === 0, 'no picture for the look-alike');
    for (const a of [NEWT, TRAP, USDG]) assert((await P.locator(opt(a)).innerText()).includes(getAddress(a)), `full address shown for ${a}`);
    const imgs = await imagesOk(P);
    assert(imgs.broken.length === 0 && imgs.foreign.length === 0, `images loaded, none from other hosts ${JSON.stringify(imgs)}`);
    // WETH (verified), TRAP (look-alike) and NEWT (creator) on screen together.
    await P.locator(opt('0x0bd7d308f8e1639fab988df18a8011f41eacad73')).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await P.waitForTimeout(300);
    await logoShot(P, 'swap-picker-light');
    await setTheme(P, 'graphite');
    await logoShot(P, 'swap-picker-dark');
    await setTheme(P, 'paper');
    await P.keyboard.press('Escape');
    // Pick NEWT so the swap field and the token check show its picture too.
    await P.getByTestId('x-swap-out').click();
    await P.getByTestId('x-token-search').fill(NEWT);
    await P.locator(`${opt(NEWT)} [data-token-icon="creator"]`).waitFor({ timeout: 30_000 });
    await P.getByTestId('x-token-search').press('Enter');
    await P.getByTestId('x-swap-out').locator('[data-token-icon="creator"]').waitFor();
    await P.locator(`[data-testid="x-risk-${NEWT}"] [data-token-icon="creator"]`).waitFor({ timeout: 30_000 });
    await logoShot(P, 'swap-field-creator-light');
    await setTheme(P, 'graphite');
    await logoShot(P, 'swap-field-creator-dark');
    await setTheme(P, 'paper');
  } finally {
    await ctx.unroute(RPC, handler);
  }
  // Home balances (live read-only reads for the watched address): ETH, USDG, WETH with their shipped logos.
  await P.reload();
  await interactive(P);
  await P.getByTestId('tab-home').click();
  await P.waitForSelector('[data-testid="home-tokens"]', { timeout: 20_000 });
  await P.waitForFunction(() => [...document.querySelectorAll('[data-testid="home-tokens"] .g-num')].some((n) => /\d/.test(n.textContent ?? '')), null, { timeout: 20_000 }).catch(() => results.notes.push('home token balances did not load within 20 s'));
  await P.waitForFunction(() => [...document.querySelectorAll('[data-testid="home-tokens"] [data-token-icon="verified"] img')].filter((i) => i.complete && i.naturalWidth > 0).length >= 3, null, { timeout: 15_000 });
  const kinds = await P.locator('[data-testid="home-tokens"] [data-token-icon]').evaluateAll((els) => els.map((e) => `${e.getAttribute('aria-label')}`));
  const himgs = await imagesOk(P);
  assert(himgs.broken.length === 0 && himgs.foreign.length === 0, `home images ${JSON.stringify(himgs)}`);
  await P.locator('[data-testid="home-tokens"]').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await P.waitForTimeout(300);
  await logoShot(P, 'home-balances-light');
  await setTheme(P, 'graphite');
  await logoShot(P, 'home-balances-dark');
  await setTheme(P, 'paper');
  // The Omega API saw token addresses only: never the watched wallet address, never a cookie.
  const urls = logoRequests.map((r) => r.url);
  assert(urls.some((u) => u.endsWith(`/4663/${NEWT}`)) && urls.some((u) => u.endsWith(`/4663/${TRAP}`)), `creator pictures asked for the unverified tokens (${urls.length})`);
  assert(!urls.some((u) => u.toLowerCase().includes(WATCH.slice(2).toLowerCase())), 'no wallet address sent to the Omega API');
  assert(!urls.some((u) => /0x5fc5360d|0x0bd7d308/.test(u)), 'no request for verified tokens (their logos ship inside)');
  assert(logoRequests.every((r) => !r.cookie), 'no cookies');
  const foreign = imageRequests.filter((u) => !u.startsWith(`chrome-extension://${extId}/`) && !u.startsWith('data:'));
  assert(foreign.length === 0, `no third-party image requests (${foreign.slice(0, 3)})`);
  return { home: kinds, logoRequests: urls.length, imageRequests: imageRequests.length };
});

await step('privacy screen', async () => {
  await P.keyboard.press('Escape');
  await palette(P, 'privacy');
  await P.waitForSelector('.x-vis');
  await shot(P, '13-privacy');
});

await step('privacy: receive, send privately (receive code → private balance Send; meta-address → 1 reviewed job through Omega), incoming scan', async () => {
  // Synthetic stealth keys (no funds, never used on any network).
  const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(0x31), new Uint8Array(32).fill(0x32));
  const v = viewerOf(keys);
  const scanKey = `omega-sk1:${bytesToHex(v.viewingKey)}:${bytesToHex(v.spendingPublicKey)}`;
  const rc = `omega-rc2:4663:0x00000000000000000000000000000000000a0011:${'0'.repeat(56)}075bcd15:${'ab'.repeat(32)}`;
  // popup: compact receive + entry point
  await P.getByText('Receive privately').waitFor();
  assert(await P.getByTestId('x-privacy-full').isVisible(), 'popup offers the full privacy flows');
  assert((await P.getByTestId('x-ps-to').count()) === 0, 'popup stays compact');
  // Popup → Send privately → a receive code is paid from the private balance: the full page opens with the code in its
  // own route (base64url, inside the extension), never the website.
  await P.getByTestId('privacy-send').click();
  await P.getByTestId('pay-send-mode').getByRole('radio', { name: 'Privately' }).click();
  await P.getByTestId('x-ps-to').fill(rc);
  await P.getByText('Receive code · new note in a pool').waitFor();
  await P.getByText(/Receive codes are paid from your private balance/).waitFor();
  const go = P.getByTestId('x-ps-go');
  assert((await go.innerText()).includes('Pay from my private balance'), `button says where the money comes from (${await go.innerText()})`);
  const [full] = await Promise.all([ctx.waitForEvent('page', { timeout: 5000 }), go.click()]);
  watchErrors(full, 'dashboard-privacy-handoff');
  await full.waitForLoadState('domcontentloaded').catch(() => undefined);
  const fullUrl = full.url();
  const param = fullUrl.split('#/privacy/')[1] ?? '';
  assert(fullUrl.startsWith(U('dashboard.html#/privacy/')) && Buffer.from(param, 'base64url').toString('utf8') === rc, `full page opened with the code in its route: ${fullUrl.slice(0, 80)}`);
  assert(!fullUrl.includes(rc) && !fullUrl.includes(`127.0.0.1:${PORT}`), 'the code stays inside the extension (no website, not in clear text)');
  // Private balance → Send opens with the code filled in, once the notes file is open (made here: synthetic
  // passphrase, no money in it).
  const pool = full.getByTestId('privacy-pool');
  await pool.getByTestId('x-notes-new').waitFor({ timeout: 30_000 });
  await pool.getByTestId('x-notes-new').fill(NOTES_PASS);
  await pool.getByTestId('x-notes-new2').fill(NOTES_PASS);
  await pool.getByTestId('x-notes-create').click();
  await pool.getByTestId('x-psend-to').waitFor({ timeout: 30_000 });
  assert((await pool.getByTestId('x-psend-to').inputValue()) === rc, 'private balance Send pre-filled with the code from the popup');
  await pool.getByText('Receive code: private money in a pool').waitFor();
  await full.close();
  await P.keyboard.press('Escape');
  const D = await ctx.newPage();
  watchErrors(D, 'dashboard-privacy');
  await D.setViewportSize({ width: 1280, height: 900 });
  await D.goto(U('dashboard.html#/privacy'));
  await D.getByTestId('x-ps-to').waitFor();
  await D.waitForFunction(() => /Not set up for this account|Could not read|\(not published\)|st:eth:0x/.test(document.body.innerText), null, { timeout: 20_000 });
  // On the full page the code goes to Private balance → Send on the same page: no new tab, nothing to the website.
  await D.getByTestId('x-ps-to').fill(rc);
  await D.getByText('Receive code · new note in a pool').waitFor();
  const pagesBefore = ctx.pages().length;
  const dashUrl = D.url();
  await D.getByTestId('x-ps-go').click();
  await D.waitForTimeout(1500);
  assert(ctx.pages().length === pagesBefore, `no page opened (${ctx.pages().length - pagesBefore} new)`);
  assert(D.url() === dashUrl, `stays on the privacy page (${D.url()})`);
  const dpool = D.getByTestId('privacy-pool');
  await dpool.getByTestId('x-notes-pass').waitFor({ timeout: 30_000 });
  await dpool.getByTestId('x-notes-pass').fill(NOTES_PASS);
  await dpool.getByTestId('x-notes-unlock').click();
  await dpool.getByTestId('x-psend-to').waitFor({ timeout: 30_000 });
  assert((await dpool.getByTestId('x-psend-to').inputValue()) === rc, 'private balance Send on the same page pre-filled with the code');
  // wrong-chain code: shown as a problem, nothing opens
  await D.getByTestId('x-ps-to').fill(rc.replace(':4663:', ':31337:'));
  await D.getByText(/This code is for chain 31337/).waitFor();
  assert(await D.getByTestId('x-ps-go').isDisabled(), 'wrong chain blocks the send');
  // stealth meta-address → transfer + announce jobs, reviewed here
  await D.getByTestId('x-ps-to').fill(`st:eth:${keys.stealthMetaAddress}`);
  await D.getByLabel('Amount').first().waitFor();
  await D.getByLabel('Amount').first().fill('0.001');
  await D.getByTestId('x-ps-go').click();
  await D.getByTestId('x-ps-jobs').waitFor({ timeout: 10_000 });
  const jobs = await send(D, 'jobs.list');
  const st = (jobs.data?.jobs ?? jobs.data ?? []).filter((j) => /stealth/i.test(j.summary ?? ''));
  // Omega's transfer router (OmegaTransferFeeRouter) is deployed on 4663: ONE job pays the stealth address, announces it
  // and pays the live STEALTH_SEND fee, all through that contract.
  const ROUTER_4663 = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/omega.json'), 'utf8')).contracts.transferFeeRouter.toLowerCase();
  assert(st.length === 1, `one stealth job through Omega's send contract (${st.length})`);
  assert(JSON.stringify(st[0]).toLowerCase().includes(ROUTER_4663), `the stealth job calls Omega's transfer router ${ROUTER_4663}`);
  // incoming: view-only scanning key, bounded finalized scan (live read-only)
  await D.getByTestId('x-sk').fill(scanKey);
  await D.getByTestId('x-scan').click();
  await D.waitForFunction(() => /announcements checked here|Could not|failed|error/i.test(document.querySelector('[data-testid="x-scan-result"]')?.textContent ?? document.body.innerText.slice(-2000)), null, { timeout: 120_000 });
  const scanned = await D.getByTestId('x-scan-result').count();
  await D.screenshot({ path: join(shots, '13b-privacy-dashboard.png'), fullPage: true });
  await D.close();
  return `rc2 → popup opens dashboard.html#/privacy/<code> → private balance Send pre-filled; on the full page Send is pre-filled in place (no tab); st: → 1 job via Omega's transfer router (pay + announce + fee); scan ${scanned ? 'completed (live 4663)' : 'reported an RPC error'}`;
});

await step('rewards & proof: HoodLock locks for watched address (live read-only)', async () => {
  await P.keyboard.press('Escape');
  await palette(P, 'rewards');
  await P.waitForFunction(() => /Data from|Could not read|No active locks/.test(document.body.innerText), null, { timeout: 25_000 }).catch(() => undefined);
  await shot(P, '14-proof-hoodlock');
  return (await P.locator('.x-sec').first().innerText()).replace(/\s+/g, ' ').slice(0, 140);
});

await step('HoodLock lock: exact approval job from live reads → review with terms (rejected, never signed)', async () => {
  // Watched address is the public WETH contract; it holds WETH and ETH on 4663, so the live reads pass the pre-flight
  // checks. The allowance to the locker is 0, so the first job is the exact approval. Nothing is authorized.
  const before = (await send(P, 'state.get')).data.jobs.length;
  await P.getByTestId('hl-lock-panel').waitFor({ timeout: 15_000 });
  await P.getByTestId('hl-lock-panel').getByRole('radio', { name: 'WETH' }).click();
  await P.getByTestId('hl-lock-panel').getByLabel('Amount to lock').fill('0.001');
  await P.getByRole('button', { name: 'Review lock' }).click();
  await P.waitForSelector('.om-review', { timeout: 30_000 });
  await P.waitForTimeout(250);
  await shot(P, '14b-hoodlock-approve-review');
  const missing = await P.locator('.om-missing').count();
  assert(missing === 0, `no missing review fields (${missing})`);
  const s = await send(P, 'state.get');
  assert(s.data.jobs.length === before + 1, 'one job prepared');
  const j = s.data.jobs[0];
  assert(j.job.kind === 'approve', `approval first (${j.job.kind})`);
  assert(j.job.material.to.toLowerCase() === '0x0bd7d308f8e1639fab988df18a8011f41eacad73', 'approve on WETH');
  assert(j.job.material.amountRaw === '1000000000000000', `exact amount (${j.job.material.amountRaw})`);
  assert((j.job.material.recipient ?? '').toLowerCase() === '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', 'spender is the HoodLock locker');
  const text = (await P.locator('.om-review').innerText()).replace(/\s+/g, ' ');
  assert(/exactly/.test(text) && /never unlimited/.test(text), 'exact approval stated');
  await P.getByRole('button', { name: /^Reject/ }).first().click();
  const after = (await send(P, 'state.get')).data.jobs.find((x) => x.job.id === j.job.id);
  assert(after.job.state === 'rejected', `rejected (${after.job.state})`);
  // The background also accepts a HoodLock lock job (built the same way the UI builds it after the approval).
  const lockData = encodeFunctionData({ abi: parseAbi(['function lock(address token, uint256 amount, uint256 unlockTime) payable returns (uint256)']), functionName: 'lock', args: ['0x0bd7d308f8e1639fab988df18a8011f41eacad73', 1000000000000000n, BigInt(Math.floor(Date.now() / 1000) + 86_400)] });
  const created = await send(P, 'jobs.create', {
    kind: 'hoodlock_lock', idempotencyKey: 'e2e_hoodlock_lock_0001',
    material: { chainId: 4663, from: WATCH, to: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', assetId: '4663:0x0bd7d308f8e1639fab988df18a8011f41eacad73', amountRaw: '1000000000000000', valueRaw: '5000000000000000' },
    tx: { to: '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f', data: lockData, value: '5000000000000000', chainId: 4663 },
    quote: { quoteId: 'e2e:hoodlock', expiresAt: Date.now() + 300_000, providerId: 'hoodlock' },
    summary: 'E2E HoodLock lock (never signed)',
    display: { unlock: 'in 1 day', irreversible: 'Cannot be undone.' },
  });
  assert(created.ok && created.data.job.kind === 'hoodlock_lock', `hoodlock_lock job accepted ${JSON.stringify(created).slice(0, 160)}`);
  await send(P, 'jobs.event', { jobId: created.data.job.id, event: { type: 'CANCEL' } });
  await P.keyboard.press('Escape');
  return `approve ${j.job.material.amountRaw} to locker, rejected; hoodlock_lock job kind accepted`;
});

await step('reduced motion (emulateMedia) → home has no running animations', async () => {
  await P.emulateMedia({ reducedMotion: 'reduce' });
  await P.keyboard.press('Escape');
  await P.getByTestId('tab-home').click();
  await P.waitForSelector('.x-home');
  await P.waitForTimeout(300);
  const names = await P.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => `${a.animationName ?? a.transitionProperty ?? a.constructor.name}@${a.effect?.target?.className?.baseVal ?? a.effect?.target?.className ?? ''}`));
  const running = names.length;
  await shot(P, '15-reduced-motion');
  await P.emulateMedia({ reducedMotion: 'no-preference' });
  assert(running === 0, `running animations: ${running} ${names.join(', ')}`);
  return `${running} running animations`;
});

const D = await ctx.newPage();
watchErrors(D, 'dashboard');
await D.setViewportSize({ width: 1440, height: 900 });
const W = D.locator('.x-desk__work');

await step('vault setup: create device key (Argon2id 64 MiB) → locked → unlock', async () => {
  await D.goto(U('dashboard.html#/vault'));
  await D.waitForSelector('text=Create a device key');
  await W.getByLabel('Passphrase', { exact: true }).fill(DEVICE_PASS);
  await W.getByLabel('Repeat passphrase').fill(DEVICE_PASS);
  await shot(D, '16-vault-setup');
  const t0 = Date.now();
  await W.getByRole('button', { name: 'Create device key' }).click();
  await W.getByRole('button', { name: 'Unlock', exact: true }).waitFor({ timeout: 30_000 });
  const createMs = Date.now() - t0;
  await W.getByLabel('Passphrase', { exact: true }).fill('wrong passphrase!!');
  await W.getByRole('button', { name: 'Unlock' }).click();
  await D.waitForSelector('text=Wrong passphrase.', { timeout: 15_000 });
  await W.getByLabel('Passphrase', { exact: true }).fill(DEVICE_PASS);
  const t1 = Date.now();
  await W.getByRole('button', { name: 'Unlock' }).click();
  await W.getByRole('button', { name: 'Self-test' }).waitFor({ timeout: 30_000 });
  const unlockMs = Date.now() - t1;
  await W.getByRole('button', { name: 'Self-test' }).click();
  await D.waitForSelector('text=Signed a random value locally');
  await shot(D, '17-vault-unlocked');
  results.perf.deviceKeyCreateMs = createMs;
  results.perf.unlockMs = unlockMs;
  return { createMs, unlockMs };
});

await step('link a device: paste a vault linking code → answer with this device key → the vault side verifies code, fingerprint and key', async () => {
  // The vault device (device A, e.g. the website) is simulated in Node with the shared PairingApprover.
  const nowS = () => BigInt(Math.floor(Date.now() / 1000));
  const vault = '0x00000000000000000000000000000000000a11ce'; // synthetic address, no contract, nothing is sent
  const keyHash = (await send(D, 'state.get')).data.vault.keyHash;
  const approver = new PairingApprover({ chainId: 4663, vault, approverKeyHash: `0x${'ab'.repeat(32)}` });
  const { qr } = approver.start(nowS());
  await D.goto(U('dashboard.html#/pair'));
  await W.getByText('Paste the linking code').waitFor();
  await W.getByTestId('pair-offer').fill('omega-pair:v9?c=4663');
  await W.getByText('different Omega version').waitFor();
  await W.getByTestId('pair-offer').fill(qr);
  const shownVault = await W.getByTestId('pair-vault').innerText();
  assert(shownVault === vault, `vault shown before answering (${shownVault})`);
  await W.getByText('Only continue if your other device shows this vault right now').waitFor();
  await W.getByTestId('pair-label').fill('E2E browser');
  await shot(D, '17b-pair-offer');
  await W.getByRole('button', { name: 'Answer', exact: true }).click();
  await W.getByTestId('pair-sas').waitFor({ timeout: 15_000 });
  const sas = (await W.getByTestId('pair-sas').innerText()).trim();
  const fingerprint = (await W.getByTestId('pair-fingerprint').innerText()).trim();
  const text = await W.getByTestId('pair-answer-text').inputValue();
  assert(/^\d{3} \d{3}$/.test(sas), `six-digit code shown (${sas})`);
  assert(await W.locator('.om-qr svg').count() === 1, 'animated answer QR shown');
  await W.getByText("until that is confirmed on chain, this device can't move anything").waitFor();
  const v = approver.addText(text, nowS());
  assert(v.sas === sas, `vault side computes the same code (${v.sas} vs ${sas})`);
  assert(v.fingerprint === fingerprint, 'vault side shows the same fingerprint');
  assert(v.newDeviceKeyHash === keyHash, 'answer carries this extension’s existing device key');
  const action = approver.approve({ sasConfirmed: true, nonce: 0n, nowSeconds: nowS(), typedCode: sas });
  assert(action.dataHash === keyHash && action.extra === v.challengeHash, 'ENROLL_DEVICE binds this key and the challenge');
  await shot(D, '17c-pair-answer');
  return { sas, frames: text.split('\n').length };
});

await step('recovery: create kit (Argon2id 256 MiB) → verify from file without exposing it', async () => {
  await D.goto(U('dashboard.html#/recovery'));
  await D.reload();
  await D.waitForSelector('text=1 · Create');
  await W.getByLabel('Kit passphrase').first().fill(KIT_PASS);
  await W.getByLabel('Repeat').fill(KIT_PASS);
  const dl = D.waitForEvent('download', { timeout: 60_000 });
  const t0 = Date.now();
  await W.getByRole('button', { name: /Create and save kit/ }).click();
  const file = await dl;
  const path = join(videoTmp, await file.suggestedFilename());
  await file.saveAs(path);
  const kitMs = Date.now() - t0;
  await D.waitForSelector('text=CREATED');
  await W.locator('input[type=file]').setInputFiles(path);
  await W.getByLabel('Kit passphrase').nth(1).fill(KIT_PASS);
  await W.getByRole('button', { name: 'Verify kit' }).click();
  await D.waitForSelector('text=Match.', { timeout: 60_000 });
  await shot(D, '18-recovery');
  results.perf.recoveryKitMs = kitMs;
  return { kitMs, bytes: statSync(path).size };
});

await step('connected sites: grant one origin (review access) ', async () => {
  await D.goto(U('dashboard.html#/sites'));
  await D.reload();
  await W.getByLabel('Add a site').fill(`http://127.0.0.1:${PORT}`);
  await W.getByRole('button', { name: 'Continue' }).click();
  await D.waitForSelector('text=Before the browser asks');
  await shot(D, '19-site-grant-explain');
  await W.getByRole('button', { name: 'Ask the browser' }).click();
  await D.waitForSelector('text=Remove access', { timeout: 10_000 });
  const scripts = await sw.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  assert(scripts.length === 2 && scripts.every((s) => s.allFrames === false && s.matches[0] === `http://127.0.0.1:${PORT}/*`), 'two top-frame scripts for this origin');
  await shot(D, '20-sites');
  return scripts.map((s) => `${s.id}:${s.world}`);
});

await step('dApp: EIP-6963 "Omega (review only)" announced, window.ethereum untouched, review opens in extension window', async () => {
  const dapp = await ctx.newPage();
  watchErrors(dapp, 'dapp');
  await dapp.goto(`http://127.0.0.1:${PORT}/dapp`);
  await dapp.waitForFunction(() => window.__providers.length > 0, null, { timeout: 5000 });
  const winP = ctx.waitForEvent('page', { timeout: 10_000 });
  const r = await dapp.evaluate(() => window.__review());
  const win = await winP;
  watchErrors(win, 'review-window');
  await win.setViewportSize({ width: 440, height: 900 });
  await win.waitForSelector('text=Our check', { timeout: 25_000 });
  await win.waitForTimeout(300);
  await shot(win, '21-site-review-risk');
  const text = await win.innerText('body');
  assert(r.ethereum === 'undefined', 'window.ethereum not created');
  assert(r.accountsError === 4200, 'eth_requestAccounts unsupported (4200)');
  assert(text.includes(`127.0.0.1:${PORT}`), 'origin from browser shown');
  assert(/[Uu]nlimited/.test(text), 'unlimited approval finding');
  await win.close();
  await dapp.close();
  return { review: r.review, accountsError: r.accountsError };
});

await step('site in an iframe / ungranted origin gets nothing', async () => {
  const other = await ctx.newPage();
  await other.goto(`http://localhost:${PORT}/dapp`); // same server, different (ungranted) origin
  await other.waitForTimeout(800);
  const n = await other.evaluate(() => window.__providers.length);
  await other.close();
  assert(n === 0, 'no provider on an ungranted origin');
});

await step('red team: child frames (sandboxed, same-origin, about:blank) of a granted page cannot open a review', async () => {
  const before = ctx.pages().length;
  const a = await ctx.newPage();
  watchErrors(a, 'attack');
  await a.goto(`http://127.0.0.1:${PORT}/attack`);
  await a.waitForTimeout(1500);
  const childProviders = await a.evaluate(() => window.__childProviders());
  const msgs = await a.evaluate(() => window.__msgs);
  const opened = ctx.pages().length - before - 1;
  await a.close();
  assert(childProviders === 0, `no provider announced inside a child frame (${childProviders})`);
  assert(!msgs.includes('child-saw-provider'), 'sandboxed / about:blank child saw no provider');
  // The granted top page's own provider may say hello (built-in wallet); a forged child request must never get an answer.
  assert(!msgs.some((m) => /^omega-review-content:forged/.test(m)), 'relay never answered a child frame');
  assert(opened === 0, `no review window opened by child frames (${opened})`);
  return { childProviders, opened };
});

await step('red team: address poisoning — a dApp pays a lookalike of an address-book entry (transfer and Universal Router SWEEP)', async () => {
  // Synthetic addresses only (engineering rule 9): the saved entry and a vanity lookalike with the same first/last 4.
  const SAVED = '0x5afe0000000000000000000000000000c0ffde30';
  const LOOKALIKE = '0x5afe1234567890abcdef1234567890abcd12de30';
  const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'; // public token contract on 4663
  const UR = '0x8876789976decbfcbbbe364623c63652db8c0904'; // Universal Router on 4663 (public contract)
  const add = await send(P, 'addressBook.add', { address: SAVED, label: 'Savings (E2E demo)', confirmed: true });
  assert(add.ok, `address saved ${JSON.stringify(add).slice(0, 160)}`);
  const transfer = encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 amount)']), args: [LOOKALIKE, 1000n] });
  const sweep = encodeAbiParameters(parseAbiParameters('address, address, uint256'), [USDG, LOOKALIKE, 0n]);
  const swap = encodeAbiParameters(parseAbiParameters('address, uint256, uint256, bytes, bool'), ['0x0000000000000000000000000000000000000002', 1000n, 1n, `0x${'0bd7d308f8e1639fab988df18a8011f41eacad73'}0001f4${USDG.slice(2)}`, true]);
  const execute = encodeFunctionData({ abi: parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline)']), args: ['0x0004', [swap, sweep], BigInt(Math.floor(Date.now() / 1000) + 600)] });
  const page = await ctx.newPage();
  watchErrors(page, 'poison');
  await page.goto(`http://127.0.0.1:${PORT}/poison`);
  await page.waitForFunction(() => window.__providers.length > 0, null, { timeout: 5000 });
  const out = {};
  for (const [name, tx] of [['transfer', { to: USDG, data: transfer, value: '0', chainId: 4663 }], ['ur_sweep', { to: UR, data: execute, value: '0', chainId: 4663 }]]) {
    const winP = ctx.waitForEvent('page', { timeout: 10_000 });
    const r = await page.evaluate((t) => window.__reviewTx(t), tx);
    assert(r.ok, `${name} review accepted: ${JSON.stringify(r)}`);
    const win = await winP;
    watchErrors(win, `poison-review-${name}`);
    await win.setViewportSize({ width: 440, height: 1000 });
    await win.waitForSelector('text=Our check', { timeout: 25_000 });
    await win.waitForTimeout(300);
    await win.locator('.om-finding--high').filter({ hasText: 'looks like' }).first().scrollIntoViewIfNeeded().catch(() => undefined);
    await shot(win, name === 'transfer' ? '22-poisoning-transfer' : '23-poisoning-ur-sweep');
    const text = await win.innerText('body');
    assert(/looks like "Savings \(E2E demo\)", but is a different address/.test(text), `${name}: poisoning finding names the entry`);
    assert(/high risk indicators found/i.test(text), `${name}: verdict is high risk`);
    assert(/looks like an address-book entry; not the same address/i.test(text), `${name}: the address row points at the finding`);
    if (name === 'ur_sweep') assert(/SWEEP/.test(text) && /V3_SWAP_EXACT_IN/.test(text), 'router commands itemized');
    const amber = await win.locator('.x-party .x-flag').count();
    assert(amber >= 1, `${name}: lookalike row carries the finding number`);
    await win.locator('.x-party').first().scrollIntoViewIfNeeded().catch(() => undefined);
    await shot(win, name === 'transfer' ? '22b-poisoning-transfer-addresses' : '23b-poisoning-ur-addresses');
    out[name] = { amberRows: amber };
    await win.close();
  }
  await page.close();
  return out;
});

await step('token pictures in approval windows: verified token on an approve request, identicon for an unknown token (light and dark)', async () => {
  const UNKNOWN = '0xe2e0000000000000000000000000000000000c33'; // synthetic: no contract, no creator picture (404)
  const RECIPIENT = '0xde00000000000000000000000000000000000b0b'; // synthetic
  // Review windows are rate-limited (3 per minute); the steps above used the bucket, so wait for it to refill.
  let last = null;
  const open = async (page, fn, arg) => {
    for (let i = 0; i < 8; i++) {
      const winP = ctx.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
      const r = await page.evaluate(fn, arg).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }));
      last = r;
      const win = await winP;
      if (win) return { r, win };
      await page.waitForTimeout(10_000);
    }
    throw new Error(`no review window: ${JSON.stringify(last)}`);
  };
  const dapp = await ctx.newPage();
  await dapp.goto(`http://127.0.0.1:${PORT}/dapp`);
  await dapp.waitForFunction(() => window.__providers.length > 0, null, { timeout: 5000 });
  const { win } = await open(dapp, () => window.__review());
  await win.setViewportSize({ width: 440, height: 900 });
  await win.waitForSelector('text=Our check', { timeout: 25_000 });
  const chip = win.getByTestId('w-token');
  await chip.locator('[data-token-icon="verified"] img').waitFor({ timeout: 10_000 });
  await win.waitForFunction(() => { const i = document.querySelector('[data-testid="w-token"] img'); return i && i.complete && i.naturalWidth > 0; });
  const chipText = await chip.innerText();
  assert(/USDG/.test(chipText) && chipText.includes(getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168')), `token chip names USDG with its full address (${chipText})`);
  assert(/Unlimited/.test(await win.innerText('body')), 'unlimited permission shown');
  const wi = await imagesOk(win);
  assert(wi.broken.length === 0 && wi.foreign.length === 0, `approval window images ${JSON.stringify(wi)}`);
  await chip.scrollIntoViewIfNeeded();
  await logoShot(win, 'approval-window-approve-light');
  await setTheme(win, 'graphite');
  await chip.scrollIntoViewIfNeeded();
  await logoShot(win, 'approval-window-approve-dark');
  await setTheme(win, 'paper');
  await win.close();
  await dapp.close();
  // An unknown token (no contract, the API has no picture): identicon from the address, address in full.
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/poison`);
  await page.waitForFunction(() => window.__providers.length > 0, null, { timeout: 5000 });
  const transfer = encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 amount)']), args: [RECIPIENT, 5n] });
  const { win: w2 } = await open(page, (t) => window.__reviewTx(t), { to: UNKNOWN, data: transfer, value: '0', chainId: 4663 });
  await w2.setViewportSize({ width: 440, height: 900 });
  await w2.waitForSelector('text=Our check', { timeout: 25_000 });
  const c2 = w2.getByTestId('w-token');
  await c2.locator(`[data-token-icon="identicon"] svg[data-identicon="${UNKNOWN}"]`).waitFor({ timeout: 10_000 });
  await w2.waitForTimeout(1500); // the creator-picture answer (404) has come back; still an identicon
  assert((await c2.locator('[data-token-icon="identicon"]').count()) === 1, 'still an identicon after the API answered');
  assert((await c2.innerText()).includes(getAddress(UNKNOWN)), 'unknown token address shown in full');
  assert(logoRequests.some((r) => r.url.endsWith(`/4663/${UNKNOWN}`)), 'the API was asked (404)');
  await c2.scrollIntoViewIfNeeded();
  await logoShot(w2, 'approval-window-unknown-token-light');
  await setTheme(w2, 'graphite');
  await c2.scrollIntoViewIfNeeded();
  await logoShot(w2, 'approval-window-unknown-token-dark');
  await setTheme(w2, 'paper');
  await w2.close();
  await page.close();
  return { approve: chipText.replace(/\s+/g, ' ') };
});

await step('red team: a granted page flooding reviews is rate-limited (≤ 3 windows per minute)', async () => {
  const dapp = await ctx.newPage();
  await dapp.goto(`http://127.0.0.1:${PORT}/dapp`);
  await dapp.waitForFunction(() => window.__providers.length > 0, null, { timeout: 5000 });
  const before = ctx.pages().length;
  const codes = await dapp.evaluate(async () => {
    const p = window.__providers.find((x) => x.info.rdns === 'local.omega.review-only').provider;
    const out = [];
    for (let i = 0; i < 8; i++) out.push(await p.request({ method: 'omega_reviewTransaction', params: [{ to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: '0x', value: '0', chainId: 4663 }] }).then(() => 'ok', (e) => e.data?.code ?? String(e.code)));
    return out;
  });
  await dapp.waitForTimeout(500);
  const opened = ctx.pages().length - before;
  for (const pg of ctx.pages()) if (pg.url().includes('dashboard.html#/review/')) await pg.close();
  await dapp.close();
  assert(opened <= 3, `at most 3 review windows (${opened})`);
  assert(codes.filter((c) => c === 'rate_limited').length >= 5, `rate limited: ${codes}`);
  return { opened, codes };
});

await step('red team: one handoff link opened in two tabs → only one tab gets the transaction', async () => {
  const calldata = '0x5ae401dc0000000000000000000000000000000000000000000000000000000000000001';
  const created = await send(P, 'jobs.create', {
    kind: 'swap', idempotencyKey: 'redteam_two_tabs_0001',
    material: { chainId: 4663, from: '0x000000000000000000000000000000000000dEaD', to: '0xcaf681a66d020601342297493863e78c959e5cb2', assetId: '4663:native', amountRaw: '1', valueRaw: '1', slippageBps: 50, providerId: 'uniswap-v3' },
    tx: { to: '0xcaf681a66d020601342297493863e78c959e5cb2', data: calldata, value: '1', chainId: 4663 },
    quote: { quoteId: 'redteam:1', expiresAt: Date.now() + 600_000, providerId: 'uniswap-v3' },
    summary: 'Red-team job (never signed)',
  });
  assert(created.ok, `job created ${JSON.stringify(created).slice(0, 200)}`);
  const jid = created.data.job.id;
  await send(P, 'jobs.event', { jobId: jid, event: { type: 'OPEN_REVIEW' } });
  await send(P, 'jobs.event', { jobId: jid, event: { type: 'USER_CONFIRMED', reviewedDigest: created.data.digest } });
  const h = await send(P, 'jobs.handoff', { jobId: jid });
  assert(h.ok, 'handoff url');
  const url = h.data.url.replace('/handoff#', '/handoff?auto=0#');
  const [t1, t2] = await Promise.all([ctx.newPage(), ctx.newPage()]);
  await Promise.all([t1.goto(url), t2.goto(url)]);
  const got = await Promise.all([t1, t2].map((t) => t.waitForFunction(() => window.__got, null, { timeout: 10_000 }).then(() => t.evaluate(() => window.__got))));
  const okCount = got.filter((g) => g.ok).length;
  const refused = got.filter((g) => !g.ok).map((g) => g.error.code);
  // clean up: reject from the tab that holds the job, so nothing stays authorizing
  const holder = got[0].ok ? t1 : t2;
  await holder.evaluate(([ext, jobId, token]) => new Promise((r) => chrome.runtime.sendMessage(ext, { v: 1, id: 'web_rt_reject01', type: 'handoff.reject', payload: { jobId, token } }, r)), [extId, jid, new URLSearchParams(h.data.url.split('#')[1]).get('t')]);
  await t1.close();
  await t2.close();
  assert(okCount === 1, `exactly one tab received the transaction (${okCount})`);
  assert(refused[0] === 'conflict', `second tab refused with conflict (${refused})`);
  return { okCount, refused };
});

await step('settings: lock now (one tap) and auto-lock choice', async () => {
  await P.bringToFront();
  await P.reload();
  await interactive(P);
  await palette(P, 'settings');
  await P.waitForSelector('text=About this build');
  await P.getByRole('radio', { name: '2 min' }).click();
  await P.getByRole('button', { name: 'Lock now' }).click();
  await P.waitForTimeout(300);
  const s = await send(P, 'state.get');
  await shot(P, '22-settings-lock');
  assert(s.data.lock === 'locked' && s.data.settings.idleLockMinutes === 2, 'locked, 2 min');
});

await step('theme: light by default, dark and back from Settings, toggle on Home', async () => {
  const theme = () => P.evaluate(() => document.documentElement.dataset.theme);
  const start = (await send(P, 'state.get')).data.settings.theme;
  await P.getByTestId('theme-seg').getByRole('radio', { name: 'Dark' }).click();
  await P.waitForFunction(() => document.documentElement.dataset.theme === 'graphite');
  const bgDark = await P.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await shot(P, '22b-settings-dark');
  await P.getByTestId('theme-seg').getByRole('radio', { name: 'Light' }).click();
  await P.waitForFunction(() => document.documentElement.dataset.theme === 'paper');
  const bgLight = await P.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await P.getByTestId('tab-home').click();
  await P.getByTestId('theme-toggle').click();
  await P.waitForFunction(() => document.documentElement.dataset.theme === 'graphite');
  const saved = (await send(P, 'state.get')).data.settings.theme;
  await P.getByTestId('theme-toggle').click();
  await P.waitForFunction(() => document.documentElement.dataset.theme === 'paper');
  assert(start === 'paper', `light is the default (${start})`);
  assert(bgDark !== bgLight, 'background changes with the theme');
  assert(saved === 'graphite', 'toggle is saved in settings');
  return { start, bgLight, bgDark, now: await theme() };
});

const WALLET_PASS = 'e2e wallet password 2026';
const WALLET_KEY = `0x${'42'.repeat(32)}`; // synthetic test key: never funded, never used on any network
let walletWords = [];
await step('wallet: create (24 words, tap to reveal) → backup quiz → ready', async () => {
  await palette(P, 'wallet');
  await P.getByTestId('w-home-new').click();
  await P.getByTestId('w-new-start').click();
  await P.getByTestId('w-pass').fill(WALLET_PASS);
  await P.getByTestId('w-pass2').fill(WALLET_PASS);
  await P.getByTestId('w-new-create').click();
  await P.getByTestId('w-new-words').waitFor({ timeout: 60_000 });
  const hidden = await P.locator('[data-testid="w-words"] li').allInnerTexts();
  assert(hidden.every((w) => !/^[a-z]+$/.test(w.trim())), 'words are hidden until tapped');
  await P.getByTestId('w-reveal').click();
  walletWords = (await P.locator('[data-testid="w-words"] li').allInnerTexts()).map((w) => w.trim());
  assert(walletWords.length === 24 && walletWords.every((w) => /^[a-z]+$/.test(w)), `24 words (${walletWords.length})`);
  await P.getByTestId('w-new-written').click();
  await P.getByTestId('w-quiz').waitFor();
  const labels = await P.locator('[data-testid="w-quiz"] label').allInnerTexts();
  const idx = labels.map((l) => Number(/#(\d+)/.exec(l)?.[1]) - 1).filter((n) => n >= 0);
  assert(idx.length === 3, `quiz asks 3 words (${labels})`);
  // a wrong answer is refused
  for (let i = 0; i < 3; i++) await P.getByTestId(`w-quiz-${i}`).fill(i === 0 ? 'zzzz' : walletWords[idx[i]]);
  await P.getByTestId('w-quiz-check').click();
  await P.waitForTimeout(400);
  const stillQuiz = await P.getByTestId('w-quiz').isVisible();
  for (let i = 0; i < 3; i++) await P.getByTestId(`w-quiz-${i}`).fill(walletWords[idx[i]]);
  await P.getByTestId('w-quiz-check').click();
  await P.getByTestId('w-new-done').waitFor();
  await shot(P, '22c-wallet-ready');
  await P.getByTestId('w-new-finish').click();
  const s = (await send(P, 'state.get')).data;
  assert(stillQuiz, 'wrong quiz answer refused');
  assert(s.wallet && !s.wallet.locked && s.wallet.backedUp && s.wallet.accounts.length === 1, 'wallet unlocked, 1 account, backed up');
  assert(s.profile.watch?.address === s.wallet.accounts[0].address, 'wallet account is the active address');
  return { account: s.wallet.accounts[0].address, kdf: s.wallet.kdf };
});

await step('wallet: import a private key, sign-sheet offers the Omega wallet, lock wipes it', async () => {
  const imp = await send(P, 'wallet.importKey', { password: WALLET_PASS, privateKey: WALLET_KEY, label: 'Imported' });
  assert(imp.ok, `imported ${JSON.stringify(imp).slice(0, 120)}`);
  const bad = await send(P, 'wallet.unlock', { password: 'wrong password!!' });
  const s1 = (await send(P, 'state.get')).data;
  assert(s1.wallet.accounts.length === 2 && s1.wallet.accounts.some((a) => a.kind === 'imported'), 'two accounts');
  const lock = await send(P, 'wallet.lock');
  const s2 = (await send(P, 'state.get')).data;
  const session = await sw.evaluate(() => chrome.storage.session.get(null).then((x) => JSON.stringify(x)));
  assert(lock.ok && s2.wallet.locked, 'wallet locked');
  assert(!session.includes(walletWords.slice(0, 4).join(' ')) && !session.toLowerCase().includes(WALLET_KEY.slice(2)), 'nothing secret in session storage after lock');
  const relock = await send(P, 'wallet.revealPhrase', { password: 'wrong password!!' });
  assert(!relock.ok, 'wrong password cannot reveal the phrase');
  // restore the public watched address for the rest of the run
  await send(P, 'watch.set', { address: WATCH, label: 'WETH contract' });
  return { wrongPassword: bad.ok ? 'accepted?!' : bad.error.code };
});

await step('search: a screen opened from the command palette highlights its own tab', async () => {
  const active = () => P.evaluate(() => document.querySelector('.g-tabbar [aria-current="page"]')?.getAttribute('data-testid'));
  const seen = {};
  for (const [q, want] of [['Bridge', 'tab-more'], ['Receive', 'tab-pay'], ['Settings', 'tab-more'], ['Swap', 'tab-swap'], ['Security', 'tab-more']]) {
    await palette(P, q);
    await P.waitForTimeout(250);
    seen[q] = await active();
    assert(seen[q] === want, `${q} highlights ${want} (got ${seen[q]})`);
  }
  // Back from a screen opened by search returns to its tab's root.
  await palette(P, 'Bridge');
  await P.getByRole('button', { name: /^Back/ }).click();
  await P.getByTestId('more').waitFor({ timeout: 3000 });
  await P.getByTestId('tab-home').click();
  return seen;
});

await step('WalletConnect: pair by link → connect window → sign message and typed data → tx rejected → disconnect (local relay)', async () => {
  const un = await send(P, 'wallet.unlock', { password: WALLET_PASS });
  assert(un.ok, 'wallet unlocked for the WalletConnect run');
  const openWc = async (p) => {
    await palette(p, 'WalletConnect');
    await p.getByTestId('wc').waitFor();
    const tab = await p.evaluate(() => document.querySelector('.g-tabbar [aria-current="page"]')?.getAttribute('data-testid'));
    assert(tab === 'tab-more', `WalletConnect opened from search highlights More (${tab})`);
  };
  const wcShot = (p, name) => shot(p, `26-${name}`);
  const detail = await wcFlow({ ctx, P, U, relayUrl: WC_RELAY_URL, send, shot: wcShot, openWc });
  await send(P, 'wallet.lock');
  await send(P, 'watch.set', { address: WATCH, label: 'WETH contract' });
  return detail;
});

await step('storage scan in the real browser: no passphrase or session material at rest', async () => {
  const local = await sw.evaluate(() => chrome.storage.local.get(null).then((x) => JSON.stringify(x)));
  const session = await sw.evaluate(() => chrome.storage.session.get(null).then((x) => JSON.stringify(x)));
  assert(!local.includes(DEVICE_PASS) && !local.includes(KIT_PASS) && !local.includes(WALLET_PASS), 'no passphrase in local');
  for (const blob of [local, session]) {
    const low = blob.toLowerCase();
    assert(!low.includes(WALLET_KEY.slice(2)), 'imported private key never at rest in plain text');
    // any 3 consecutive recovery words, in any JSON form
    for (let i = 0; i + 3 <= walletWords.length; i++) assert(!new RegExp(walletWords.slice(i, i + 3).join('[^a-z]{1,4}')).test(low), 'recovery words never at rest in plain text');
  }
  assert(!session.includes(DEVICE_PASS) && !session.includes('"wrapped"'), 'no session key material after lock');
  const keys = Object.keys(JSON.parse(local));
  return { localKeys: keys, localBytes: local.length };
});

await step('side panel page (400 px)', async () => {
  const S = await ctx.newPage();
  await S.setViewportSize({ width: 400, height: 860 });
  await S.goto(U('sidepanel.html'));
  await interactive(S);
  await S.waitForTimeout(600);
  await shot(S, '23-sidepanel');
  await S.close();
});

await step('dashboard: multi-pane workspace (rail · Core · task · proof tape)', async () => {
  await D.goto(U('dashboard.html#/home'));
  await D.reload();
  await interactive(D);
  await W.getByText('You get at least').waitFor({ timeout: 25_000 }).catch(() => results.notes.push('dashboard quote did not load'));
  await D.waitForTimeout(500);
  await shot(D, '24-dashboard');
  const panes = await D.evaluate(() => ['.x-rail', '.x-desk__core', '.x-desk__work', '.x-desk__tape'].map((q) => Math.round(document.querySelector(q)?.getBoundingClientRect().width ?? 0)));
  assert(panes.every((w) => w > 150), `four panes visible ${panes}`);
  await D.goto(U('dashboard.html#/security'));
  await D.reload();
  await interactive(D);
  await D.waitForTimeout(1500);
  await shot(D, '24b-dashboard-security');
  if (onbTab && !onbTab.isClosed()) {
    await onbTab.setViewportSize({ width: 1280, height: 860 });
    await onbTab.reload();
    await onbTab.waitForTimeout(600);
    await shot(onbTab, '25-dashboard-onboarded-tab');
  }
});

await step('timing: cold (worker stopped) and warm popup opens', async () => {
  const cdp = await ctx.newCDPSession(P);
  await cdp.send('ServiceWorker.enable');
  const cold = [];
  for (let i = 0; i < 3; i++) {
    await cdp.send('ServiceWorker.stopAllWorkers');
    await P.waitForTimeout(300);
    await P.goto(U('popup.html'));
    cold.push(await interactive(P));
  }
  const warm = [];
  for (let i = 0; i < 7; i++) {
    await P.goto(U('popup.html'));
    warm.push(await interactive(P));
  }
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  results.perf.coldWorkerStoppedMs = cold;
  results.perf.warmMs = warm;
  results.perf.coldMedianMs = med(cold);
  results.perf.warmMedianMs = med(warm);
  return { cold, warm };
});

results.errors = errors;
await ctx.close();
server.close();
await relay.close();
// Keep the popup's navigation video.
const vids = readdirSync(videoTmp).filter((f) => f.endsWith('.webm')).map((f) => ({ f, s: statSync(join(videoTmp, f)).size }));
vids.sort((a, b) => b.s - a.s);
if (vids[0]) renameSync(join(videoTmp, vids[0].f), join(shots, 'omega-navigation.webm'));
rmSync(videoTmp, { recursive: true, force: true });
results.finishedAt = new Date().toISOString();
results.passed = results.steps.filter((s) => s.ok).length;
results.failed = results.steps.filter((s) => !s.ok).length;
writeFileSync(join(shots, 'e2e-results.json'), JSON.stringify(results, null, 2));
console.log(`\nE2E: ${results.passed} passed, ${results.failed} failed · perf ${JSON.stringify(results.perf)} · page errors ${errors.length}`);
if (errors.length) console.log(errors.slice(0, 10).join('\n'));
process.exit(results.failed ? 1 : 0);
