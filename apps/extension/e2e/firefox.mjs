#!/usr/bin/env node
/**
 * End-to-end run of the Firefox build in REAL Firefox (the installed release, headless), driven over Marionette
 * (e2e/marionette.mjs; Playwright cannot open moz-extension:// pages). Builds the Firefox e2e flavour, installs it as a
 * temporary add-on (like about:debugging), starts a local anvil (chain 31337) and the local dApp server, then walks:
 * onboarding → create wallet → backup quiz → lock/unlock → site access → dApp connect over EIP-6963 → approval window
 * for a signature (approved, signature checked) and a transaction (REJECTED: nothing is broadcast) → swap review
 * (website signing hidden in Firefox) → HoodLock → bridge → settings dark/light → side view → storage scan.
 *   node e2e/firefox.mjs [--no-build]
 * Synthetic data only: a fresh random wallet, a local chain, a public contract address as the watched address.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { recoverMessageAddress } from 'viem';
import { startServer } from './server.mjs';
import { launchFirefox } from './marionette.mjs';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_FF_E2E_PORT ?? 4417);
const ANVIL_PORT = Number(process.env.OMEGA_FF_ANVIL_PORT ?? 8746);
const MARIONETTE_PORT = Number(process.env.OMEGA_FF_MARIONETTE_PORT ?? 2931);
const dist = process.env.OMEGA_EXT_DIST ? resolve(root, process.env.OMEGA_EXT_DIST) : join(root, 'dist-firefox-e2e');
const shots = process.env.OMEGA_FF_E2E_SHOTS ? resolve(root, process.env.OMEGA_FF_E2E_SHOTS) : join(root, 'shots/firefox');
const GECKO_ID = 'omega@omegavault.tech';
const UUID = '0e2e0e2e-0000-4000-8000-00000000f1fe'; // fixed moz-extension host for this test profile only
const U = (p) => `moz-extension://${UUID}/${p}`;
const WATCH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'; // WETH contract on 4663: public contract, no individual's wallet
const WALLET_PASS = 'e2e firefox wallet password 2026';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const ANVIL = process.env.OMEGA_ANVIL_BIN ?? join(homedir(), '.foundry/bin/anvil');

if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip', '--browser', 'firefox'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist, OMEGA_DEV_RPC: `http://127.0.0.1:${ANVIL_PORT}` },
  });
}
mkdirSync(shots, { recursive: true });

const results = { startedAt: new Date().toISOString(), firefox: '', steps: [], notes: [] };
let F;
const step = async (name, fn) => {
  const t = performance.now();
  try {
    const detail = await fn();
    results.steps.push({ name, ok: true, ms: Math.round(performance.now() - t), ...(detail ? { detail } : {}) });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  } catch (e) {
    results.steps.push({ name, ok: false, ms: Math.round(performance.now() - t), error: String(e?.message ?? e).split('\n')[0] });
    console.log(`  ✗ ${name} — ${String(e?.message ?? e).split('\n')[0]}`);
    await shot(`FAIL-${String(results.steps.length).padStart(2, '0')}`).catch(() => undefined);
  }
};
const assert = (c, m) => {
  if (!c) throw new Error(`assertion failed: ${m}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => writeFileSync(join(shots, `${name}.png`), await F.screenshot());

// ---- local chain (anvil) and dApp server
async function rpc(method, params = []) {
  const r = await fetch(`http://127.0.0.1:${ANVIL_PORT}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
assert(existsSync(ANVIL), `anvil not found at ${ANVIL} (install Foundry or set OMEGA_ANVIL_BIN)`);
const anvil = spawn(ANVIL, ['--port', String(ANVIL_PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
for (let i = 0; ; i++) {
  try {
    await rpc('eth_chainId');
    break;
  } catch {
    if (i > 100) throw new Error('anvil did not start');
    await sleep(100);
  }
}
const server = await startServer(PORT);
const server2 = await startServer(PORT + 1); // same host, another port: never granted

// ---- real Firefox
F = await launchFirefox({ port: MARIONETTE_PORT, prefs: { 'extensions.webextensions.uuids': JSON.stringify({ [GECKO_ID]: UUID }) }, width: 1280, height: 900 });
results.firefox = F.version;
console.log(`Firefox ${F.version}`);

/** Send an extension message from the current extension page (what the UI does). */
const send = (type, payload = {}) => F.eval((w, type, payload) => w.chrome.runtime.sendMessage({ v: 1, id: `ff_${Math.random().toString(16).slice(2, 14)}`, type, payload }), type, payload);
const state = async () => (await send('state.get')).data;
const tid = (id) => `[data-testid="${id}"]`;
const clickX = async (xpath) => {
  const end = Date.now() + 15_000;
  for (;;) {
    try {
      const r = await F.cmd('WebDriver:FindElement', { using: 'xpath', value: xpath });
      await F.cmd('WebDriver:ElementClick', { id: F.elId(r.value ?? r) });
      return;
    } catch (e) {
      if (Date.now() > end) throw new Error(`click ${xpath}: ${e.message}`);
      await sleep(150);
    }
  }
};
const bodyHas = (re, what, timeout = 15_000) => F.waitFor((w, src) => new RegExp(src).test(w.document.body.innerText), { timeout, what }, re.source);
const interactive = () => F.waitFor((w) => w.performance.getEntriesByName('omega:interactive').length > 0, { what: 'omega:interactive' });
const pressEscape = () => F.cmd('WebDriver:PerformActions', { actions: [{ type: 'key', id: 'kbd', actions: [{ type: 'keyDown', value: '' }, { type: 'keyUp', value: '' }] }] }).then(() => F.cmd('WebDriver:ReleaseActions'));

let main; // the extension tab the run drives (the onboarding tab the extension opened at install)
let account = '';
let dappHandle = '';

try {
  await step('install as a temporary add-on in real Firefox; event page answers; Firefox manifest', async () => {
    const id = await F.installTemporaryAddon(dist);
    assert(id === GECKO_ID, `add-on id ${id}`);
    // onInstalled opens onboarding.html in a new tab: proves the background event page ran.
    const end = Date.now() + 10_000;
    for (;;) {
      for (const h of await F.handles()) {
        await F.switchTo(h);
        if ((await F.url()).startsWith(U('onboarding.html'))) main = h;
      }
      if (main || Date.now() > end) break;
      await sleep(200);
    }
    assert(main, 'onboarding tab opened by the background page on install');
    await F.switchTo(main);
    await F.waitFor((w) => w.document.readyState === 'complete' && !!w.chrome?.runtime, { what: 'onboarding page loaded' });
    const m = await F.eval((w) => w.chrome.runtime.getManifest());
    assert(/\/background\.js$/.test(m.background.scripts?.[0] ?? '') && m.background.type === 'module' && !m.background.service_worker, `event page background (${JSON.stringify(m.background)})`);
    assert(m.browser_specific_settings.gecko.id === GECKO_ID, 'gecko id');
    assert(/sidepanel\.html$/.test(m.sidebar_action?.default_panel ?? '') && !m.side_panel, 'sidebar_action instead of side_panel');
    assert(!m.externally_connectable, 'no externally_connectable');
    const s = await state();
    assert(s.flavour === 'dev' && s.handoffAvailable === false, `handoff hidden in Firefox (${s.handoffAvailable})`);
    const apis = await F.eval((w) => ({ session: typeof w.chrome.storage.session?.get, setAccessLevel: typeof w.chrome.storage.session?.setAccessLevel, sidePanel: typeof w.chrome.sidePanel, sidebar: typeof w.chrome.sidebarAction?.open, scripting: typeof w.chrome.scripting?.registerContentScripts, windows: typeof w.chrome.windows?.create }));
    assert(apis.session === 'function' && apis.sidebar === 'function' && apis.windows === 'function', `APIs ${JSON.stringify(apis)}`);
    return { firefox: F.version, apis };
  });

  await step('onboarding: limits → choices → create wallet (24 words, tap to reveal) → backup quiz → ready', async () => {
    await F.go(U('popup.html'));
    await interactive();
    await F.setWindowRect({ width: 380, height: 640 });
    await F.find('#onb-limits', { timeout: 5000 }).catch(async () => {
      await pressEscape();
      await F.find('#onb-limits');
    });
    await sleep(1600); // the reveal finishes on its own (≤ 1.5 s)
    await shot('01-onboarding');
    await clickX("//button[contains(., 'Continue')]");
    await F.find('#onb-choose');
    await shot('02-onboarding-choices');
    await clickX("//button[contains(., 'Create a new wallet')]");
    await F.click(tid('w-new-start'));
    await F.type(tid('w-pass'), WALLET_PASS);
    await F.type(tid('w-pass2'), WALLET_PASS);
    await F.click(tid('w-new-create'));
    await F.find(tid('w-new-words'), { timeout: 60_000 });
    const hidden = await F.eval((w) => Array.from(w.document.querySelectorAll('[data-testid="w-words"] li'), (li) => li.innerText.trim()));
    assert(hidden.length && hidden.every((x) => !/^[a-z]+$/.test(x)), 'words hidden until tapped');
    await F.click(tid('w-reveal'));
    const words = await F.eval((w) => Array.from(w.document.querySelectorAll('[data-testid="w-words"] li'), (li) => li.innerText.trim()));
    assert(words.length === 24 && words.every((x) => /^[a-z]+$/.test(x)), `24 words (${words.length})`);
    await F.click(tid('w-new-written'));
    await F.find(tid('w-quiz'));
    const idx = await F.eval((w) => Array.from(w.document.querySelectorAll('[data-testid="w-quiz"] label'), (l) => Number(/#(\d+)/.exec(l.innerText)?.[1]) - 1).filter((n) => n >= 0));
    assert(idx.length === 3, `quiz asks 3 words (${idx})`);
    await F.type(tid('w-quiz-0'), 'zzzz');
    await F.type(tid('w-quiz-1'), words[idx[1]]);
    await F.type(tid('w-quiz-2'), words[idx[2]]);
    await F.click(tid('w-quiz-check'));
    await sleep(400);
    assert(await F.eval((w) => !!w.document.querySelector('[data-testid="w-quiz"]')), 'wrong quiz answer refused');
    await F.type(tid('w-quiz-0'), words[idx[0]]);
    await F.click(tid('w-quiz-check'));
    await F.find(tid('w-new-done'));
    await shot('03-wallet-ready');
    await F.click(tid('w-new-finish'));
    await F.find('.x-home', { timeout: 10_000 });
    const s = await state();
    assert(s.wallet && !s.wallet.locked && s.wallet.backedUp && s.wallet.accounts.length === 1, 'wallet unlocked, 1 account, backed up');
    account = s.wallet.accounts[0].address;
    await sleep(400);
    await shot('04-home-wallet');
    // keep the words out of the run's memory
    words.length = 0;
    return { account, kdf: s.wallet.kdf };
  });

  await step('lock → unlock with the password (wrong password refused)', async () => {
    await F.setWindowRect({ width: 1280, height: 900 });
    const l = await send('wallet.lock');
    assert(l.ok && (await state()).wallet.locked, 'locked');
    await F.go(U('dashboard.html#/wallet'));
    await interactive();
    await F.type(tid('w-unlock-pass'), 'not the password!!');
    await clickX("//form[@data-testid='w-unlock']//button[@type='submit']");
    await bodyHas(/[Ww]rong|incorrect|didn.t match|not right/, 'wrong password message');
    assert((await state()).wallet.locked, 'still locked after a wrong password');
    await F.type(tid('w-unlock-pass'), WALLET_PASS);
    await clickX("//form[@data-testid='w-unlock']//button[@type='submit']");
    await F.waitFor((w) => w.chrome.runtime.sendMessage({ v: 1, id: `ff_${Math.random().toString(16).slice(2, 14)}`, type: 'state.get', payload: {} }).then((r) => r.data.wallet.locked === false), { what: 'unlocked' });
    await sleep(300);
    await shot('05-wallet-unlocked');
    const alarms = await F.eval((w) => w.chrome.alarms.getAll().then((a) => a.map((x) => x.name)));
    assert(alarms.includes('omega.wallet.autolock'), `auto-lock alarm set (${alarms})`);
    return { alarms };
  });

  await step('site access: allow the dApp origin from Sites → two top-frame content scripts (ISOLATED + MAIN)', async () => {
    await F.go(U('dashboard.html#/sites'));
    await interactive();
    await F.type('input[aria-label="Add a site"], input[name="origin"], #site-origin', `http://127.0.0.1:${PORT}`).catch(async () => {
      // the field is labelled "Add a site"
      const r = await F.cmd('WebDriver:FindElement', { using: 'xpath', value: "//label[contains(., 'Add a site')]/following::input[1] | //input[@aria-label='Add a site']" });
      await F.cmd('WebDriver:ElementSendKeys', { id: F.elId(r.value ?? r), text: `http://127.0.0.1:${PORT}` });
    });
    await clickX("//button[normalize-space(.)='Continue']");
    await bodyHas(/Before the browser asks/, 'explanation');
    await shot('06-site-explain');
    await clickX("//button[contains(., 'Ask the browser')]");
    // Firefox shows its own permission prompt for exactly this site; the run clicks Allow in the browser UI.
    const prompt = await F.acceptPermissionPrompt();
    results.notes.push(`Firefox permission prompt: ${prompt.slice(0, 160)}`);
    await F.waitFor((w) => w.chrome.runtime.sendMessage({ v: 1, id: `ff_${Math.random().toString(16).slice(2, 14)}`, type: 'state.get', payload: {} }).then((r) => r.data.grants.length === 1 || w.document.querySelector('.om-field__error, [role="alert"]')?.innerText), { what: 'site granted' }).then((v) => assert(v === true, `grant failed: ${v}`));
    const scripts = await F.eval((w) => w.chrome.scripting.getRegisteredContentScripts());
    assert(scripts.length === 2 && scripts.every((s) => s.allFrames === false && s.matches[0] === 'http://127.0.0.1/*'), `two top-frame scripts (Firefox patterns carry no port) (${JSON.stringify(scripts)})`);
    assert(scripts.some((s) => s.world === 'MAIN') && scripts.some((s) => (s.world ?? 'ISOLATED') === 'ISOLATED'), 'MAIN + ISOLATED');
    await shot('07-sites');
    return scripts.map((s) => `${s.id}:${s.world ?? 'ISOLATED'}`);
  });

  const dappState = async () => JSON.parse(await F.eval((w) => w.__state()));
  const waitOut = async (name, timeout = 30_000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const s = await dappState();
      if (s.out[name] && !s.out[name].pending) return s.out[name];
      if (Date.now() > end) throw new Error(`dApp ${name} did not settle`);
      await sleep(150);
    }
  };
  /** Start a dApp call that opens the approval window; switch to it and wait for it to load. */
  const openApproval = async (start, name) => {
    const before = await F.handles();
    await start();
    await F.waitForNewWindow(before);
    await F.find(tid('w-approve'), { timeout: 20_000 });
    await sleep(500);
    await shot(name);
    return F.current();
  };

  await step('dApp: EIP-6963 announces "Omega" (tech.omegavault.wallet), window.ethereum untouched, connect in the approval window', async () => {
    dappHandle = await F.newTab();
    await F.go(`http://127.0.0.1:${PORT}/wallet-dapp`);
    const s0 = await F.waitFor((w) => w.__providers?.length > 0 && w.__state(), { what: 'EIP-6963 announce' }).then(JSON.parse);
    assert(s0.providers.includes('tech.omegavault.wallet'), `wallet provider announced (${s0.providers})`);
    assert(s0.ethereum === 'undefined', 'window.ethereum not created');
    await openApproval(() => F.eval((w) => w.__connect()), '08-approve-connect');
    const text = await F.text();
    assert(text.includes(`127.0.0.1:${PORT}`), 'origin from the browser shown');
    await F.click(tid('w-approve-go'), { timeout: 20_000 });
    await F.find(tid('w-approve-done'), { timeout: 15_000 });
    await F.switchTo(dappHandle);
    const out = await waitOut('connect');
    assert(out.ok && out.v.length === 1 && out.v[0].toLowerCase() === account.toLowerCase(), `connected account (${JSON.stringify(out)})`);
    return { accounts: out.v };
  });

  // The approval window closes itself shortly after a decision; make sure we are back on the dApp tab.
  const backToDapp = async () => {
    await sleep(1600);
    await F.switchTo(dappHandle);
  };

  await step('approval window: personal_sign shown as text → approved → signature recovers to the account', async () => {
    await backToDapp();
    const msg = 'Sign in to the E2E wallet dApp (synthetic, Firefox)';
    await openApproval(() => F.eval((w, m) => w.__sign(m), msg), '09-approve-sign');
    const shown = await F.text(tid('w-message'));
    assert(shown.includes(msg), `message shown as text (${shown.slice(0, 80)})`);
    await F.click(tid('w-approve-go'), { timeout: 20_000 });
    await F.find(tid('w-approve-done'), { timeout: 15_000 });
    await F.switchTo(dappHandle);
    const out = await waitOut('sign');
    assert(out.ok, `signed (${JSON.stringify(out)})`);
    const rec = await recoverMessageAddress({ message: msg, signature: out.v.sig });
    assert(rec.toLowerCase() === account.toLowerCase(), 'signature recovers to the account');
    return { signer: rec };
  });

  await step('approval window: transaction on local anvil (31337) shows the max fee → REJECTED, nothing broadcast', async () => {
    await backToDapp();
    // Synthetic local funds so the fee quote is realistic. Local chain only.
    await rpc('anvil_setBalance', [account, '0xDE0B6B3A7640000']);
    const blockBefore = await rpc('eth_blockNumber');
    await F.eval((w) => w.__switch('0x7a69'));
    const sw = await waitOut('switch');
    assert(sw.ok, `switched to 31337 (${JSON.stringify(sw)})`);
    await openApproval(() => F.eval((w, to) => w.__tx(to), DEAD), '10-approve-tx');
    await F.find(tid('w-fee'), { timeout: 20_000 });
    const fee = await F.text(tid('w-fee'));
    await shot('10-approve-tx');
    await F.click(tid('w-reject'));
    await F.find(tid('w-approve-done'), { timeout: 15_000 }).catch(() => undefined);
    await F.switchTo(dappHandle);
    const out = await waitOut('tx');
    assert(!out.ok && out.code === 4001, `rejection reaches the dApp as 4001 (${JSON.stringify(out)})`);
    const nonce = await rpc('eth_getTransactionCount', [account, 'latest']);
    const pending = await rpc('eth_getTransactionCount', [account, 'pending']);
    const blockAfter = await rpc('eth_blockNumber');
    assert(nonce === '0x0' && pending === '0x0' && blockAfter === blockBefore, `nothing broadcast (nonce ${nonce}/${pending}, block ${blockBefore}→${blockAfter})`);
    return { fee, nonce, block: blockAfter };
  });

  await step('same host on another port and an ungranted host: no wallet, no approval window (Firefox patterns have no port)', async () => {
    const before = await F.handles();
    const out = {};
    for (const url of [`http://127.0.0.1:${PORT + 1}/wallet-dapp`, `http://localhost:${PORT}/wallet-dapp`]) {
      await F.switchTo(dappHandle);
      await F.go(url);
      await sleep(2200); // the inpage script waits up to 1.5 s for the extension's answer before announcing anything
      const st = JSON.parse(await F.eval((w) => w.__state()));
      out[url] = st.providers;
      assert(!st.providers.includes('tech.omegavault.wallet'), `${url}: no wallet provider (${st.providers})`);
      if (st.providers.length) {
        await F.eval((w) => w.__connect());
        await sleep(1500);
        const r = JSON.parse(await F.eval((w) => w.__state())).out.connect;
        assert(r && !r.ok, `${url}: connect refused (${JSON.stringify(r)})`);
      }
    }
    const opened = (await F.handles()).filter((h) => !before.includes(h));
    assert(opened.length === 0, `no approval window opened (${opened.length})`);
    await F.go(`http://127.0.0.1:${PORT}/wallet-dapp`);
    return out;
  });

  await step('swap: live quote → review (every field) → sign sheet: website signing hidden with the Firefox reason', async () => {
    await F.switchTo(main);
    const ws = await send('watch.set', { address: WATCH, label: 'WETH contract' });
    assert(ws.ok, `watch the public WETH contract (${JSON.stringify(ws).slice(0, 200)})`);
    await F.go(U('dashboard.html#/swap'));
    await interactive();
    await bodyHas(/Best price/, 'swap screen');
    let quoted = true;
    await bodyHas(/You get at least/, 'live quote', 25_000).catch(() => {
      quoted = false;
      results.notes.push('live 4663 quote did not load within 25 s (network); review part skipped');
    });
    await sleep(300);
    await shot('11-swap-quote');
    if (!quoted) return 'swap screen rendered; no live quote';
    await clickX("//button[contains(., 'Review swap')]");
    await F.find('.om-review', { timeout: 15_000 });
    await sleep(300);
    await shot('12-swap-review');
    const missing = await F.eval((w) => w.document.querySelectorAll('.om-missing').length);
    assert(missing === 0, `no missing review fields (${missing})`);
    await clickX("//button[normalize-space(.)='Authorize']");
    await F.find(tid('sign-sheet'));
    await sleep(700); // sheet animation
    const sheet = await F.eval((w) => ({ wallet: w.document.querySelector('[data-testid="sign-wallet"]')?.disabled, web: w.document.querySelector('[data-testid="sign-web"]')?.disabled, text: w.document.querySelector('[data-testid="sign-sheet"]')?.innerText }));
    await shot('13-sign-sheet-firefox');
    assert(sheet.web === true, 'website signing disabled in Firefox');
    assert(/Not available in Firefox yet/.test(sheet.text), 'Firefox reason shown');
    const jobs = (await state()).jobs;
    if (jobs[0]) await send('jobs.event', { jobId: jobs[0].job.id, event: { type: 'USER_REJECTED' } });
    return { signWalletDisabled: sheet.wallet, signWebDisabled: sheet.web };
  });

  await step('HoodLock (rewards & proof) screen renders with live read-only data', async () => {
    await F.go(U('dashboard.html#/proof'));
    await interactive();
    await bodyHas(/Data from|Could not read|No active locks/, 'HoodLock data', 25_000).catch(() => results.notes.push('HoodLock data did not load within 25 s'));
    await F.find(tid('hl-lock-panel'), { timeout: 15_000 });
    await sleep(300);
    await shot('14-hoodlock');
    return (await F.text('.x-sec')).replace(/\s+/g, ' ').slice(0, 120);
  });

  await step('bridge screen renders (official bridge + partner routes, Firefox note)', async () => {
    await F.go(U('dashboard.html#/bridge'));
    await interactive();
    await bodyHas(/Compare ways to move ETH/, 'bridge');
    await sleep(500);
    await shot('15-bridge');
    // Compare partner routes for 0.01 ETH (read-only quotes from Across / Relay; nothing is prepared or signed).
    const amount = await F.cmd('WebDriver:FindElement', { using: 'xpath', value: "//section[.//*[contains(., 'Compare ways to move ETH')]]//input[not(@type='checkbox')] | //*[contains(@class,'om-amount')]//input" });
    await F.cmd('WebDriver:ElementSendKeys', { id: F.elId(amount.value ?? amount), text: '0.01' });
    await clickX("//button[contains(., 'Compare prices')]");
    await F.find(tid('x-route-compare'), { timeout: 30_000 });
    await F.eval((w) => w.document.querySelector('[data-testid="x-route-compare"]').scrollIntoView({ block: 'center' }));
    await sleep(400);
    await shot('15b-bridge-routes');
    const t = await F.eval((w) => w.document.body.textContent);
    assert(/Compare ways to move ETH/.test(t), 'route comparison rendered');
    assert(/in Firefox, only your Omega wallet for now/.test(t), 'Firefox note on partner routes');
    return 'official bridge + Across/Relay comparison; Firefox note shown';
  });

  /** Click a theme radio until the page shows it (a click during a re-render can be lost). */
  const setTheme = async (label, want) => {
    for (let i = 0; ; i++) {
      await clickX(`//*[@data-testid='theme-seg']//*[@role='radio'][normalize-space(.)='${label}']`);
      try {
        return await F.waitFor((w, t) => w.document.documentElement.dataset.theme === t, { what: `${label} theme`, timeout: 4000 }, want);
      } catch (e) {
        if (i >= 2) throw e;
      }
    }
  };
  await step('settings: dark and light from Settings, saved', async () => {
    await F.go(U('dashboard.html#/settings'));
    await interactive();
    await bodyHas(/About this build/, 'settings');
    await setTheme('Dark', 'graphite');
    const bgDark = await F.eval((w) => w.getComputedStyle(w.document.body).backgroundColor);
    await sleep(300);
    await shot('16-settings-dark');
    assert((await state()).settings.theme === 'graphite', 'dark saved');
    await setTheme('Light', 'paper');
    const bgLight = await F.eval((w) => w.getComputedStyle(w.document.body).backgroundColor);
    await sleep(300);
    await shot('17-settings-light');
    assert(bgDark !== bgLight, 'background changes with the theme');
    const id = await F.text();
    assert(id.includes(GECKO_ID), 'Settings shows the Firefox add-on id');
    return { bgDark, bgLight };
  });

  await step('side view: sidebar page renders; Firefox opens it with sidebarAction (no sidePanel)', async () => {
    await F.go(U('sidepanel.html'));
    await interactive();
    await F.setWindowRect({ width: 420, height: 860 });
    await sleep(600);
    await shot('18-sidebar');
    await F.setWindowRect({ width: 1280, height: 900 });
    const apis = await F.eval((w) => ({ sidePanel: typeof w.chrome.sidePanel, sidebar: typeof w.chrome.sidebarAction?.open }));
    assert(apis.sidePanel === 'undefined' && apis.sidebar === 'function', JSON.stringify(apis));
    return apis;
  });

  await step('storage scan in real Firefox: no password or session secret in storage.local; session is wiped on lock', async () => {
    await F.go(U('dashboard.html#/home'));
    await interactive();
    const local = await F.eval((w) => w.chrome.storage.local.get(null).then((x) => JSON.stringify(x)));
    assert(!local.includes(WALLET_PASS), 'password not in storage.local');
    assert(/"omega\.wallet"/.test(local) && !/"omega\.walletSession"/.test(local), 'wallet record in local, no session record there');
    await send('wallet.lock');
    const session = await F.eval((w) => w.chrome.storage.session.get(null).then((x) => JSON.stringify(x)));
    assert(!session.includes('omega.walletSession'), 'wallet session record gone after lock');
    assert(!session.includes(WALLET_PASS), 'password not in storage.session');
    return { localBytes: local.length, sessionBytes: session.length };
  });
} finally {
  results.finishedAt = new Date().toISOString();
  const ok = results.steps.filter((s) => s.ok).length;
  results.summary = `${ok}/${results.steps.length} steps passed`;
  writeFileSync(join(shots, 'e2e-results.json'), JSON.stringify(results, null, 2) + '\n');
  console.log(`\nFirefox e2e: ${results.summary}${results.notes.length ? `\nnotes: ${results.notes.join('; ')}` : ''}`);
  await F?.close().catch(() => undefined);
  server.close();
  server2.close();
  anvil.kill();
  process.exitCode = results.steps.every((s) => s.ok) ? 0 : 1;
}
