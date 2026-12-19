#!/usr/bin/env node
/**
 * Store images for the Chrome Web Store and Firefox Add-ons, captured from the REAL extension (no mock-ups):
 *   store/assets/screenshot-{1..5}-<name>.png   home, bridge, privacy, vault, approval window; 1280×800 PNG, no alpha
 *                                               (Chrome: 1280×800 or 640×400, up to 5; AMO: any size, 1280×800 recommended)
 *   store/assets/promo-small-440x280.png        Chrome small promo tile
 *   store/assets/marquee-1400x560.png           Chrome marquee promo tile (optional upload)
 *   store/assets/store-icon-128.png             Chrome store icon: 96×96 artwork centred in 128×128, transparent edge
 *   store/assets/amo-icon-64.png                AMO icon (AMO takes the manifest icon by default; this is a spare)
 *
 * How: builds the E2E flavour of the extension (scripts/build.mjs --dev with OMEGA_E2E=1, the same build e2e/run.mjs
 * and e2e/shots-redesign.mjs use, because Playwright cannot click Chrome's own permission bubble and the approval
 * window needs a site with access) into a temp folder, loads it unpacked in Playwright Chromium with a throw-away
 * profile, creates a fresh wallet with a synthetic password (never funded, never shown, deleted with the profile),
 * turns on the built-in DEMO data for the number screens, and opens a local test page that asks the wallet to connect
 * so the real approval window appears. Nothing is signed or broadcast; no real address, key or personal data appears.
 * Each capture is taken at 2× and framed at 1× on the Omega Glass background (packages/design/src/glass/tokens.css)
 * with the official mark (packages/design/assets/brand/omega-logo-official-traced.svg) and a short caption.
 *
 *   node apps/extension/scripts/store-shots.mjs [--no-build] [--keep-raw]
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startServer } from '../e2e/server.mjs';
import { markSvg } from '../../../packages/design/src/brand/mark.ts';

const root = resolve(import.meta.dirname, '..');
const repo = resolve(root, '../..');
const dist = join(root, '.dist-store');
const out = join(root, 'store', 'assets');
const raw = join(out, '.raw');
const PORT = 4471;
const PASS = 'synthetic store screenshot pass 2026';
const argv = process.argv.slice(2);

if (!argv.includes('--no-build') || !existsSync(join(dist, 'manifest.json'))) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_EXT_DIST: dist, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}` } });
}
rmSync(out, { recursive: true, force: true });
mkdirSync(raw, { recursive: true });

// ---------------------------------------------------------------------------------------------------------------
// 1. Capture the real screens.
// ---------------------------------------------------------------------------------------------------------------
const server = await startServer(PORT);
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  viewport: { width: 380, height: 600 },
  deviceScaleFactor: 2,
  reducedMotion: 'reduce',
});
const errors = [];
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const U = (p) => `chrome-extension://${new URL(sw.url()).host}/${p}`;
await ctx.waitForEvent('page', { timeout: 4000 }).then((p) => p.close()).catch(() => undefined);

const P = await ctx.newPage();
P.on('pageerror', (e) => errors.push(e.message));
const msg = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `store_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
const ready = (p) => p.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
const snap = async (p, name, wait = 700) => {
  await p.waitForTimeout(wait);
  await p.screenshot({ path: join(raw, `${name}.png`) });
};
const tab = async (id) => {
  await P.getByTestId(`tab-${id}`).click();
  await P.waitForTimeout(350);
};
const more = async (id) => {
  await tab('more');
  await P.getByTestId(`more-${id}`).click();
};

await P.goto(U('popup.html'));
await ready(P);
await msg('settings.update', { theme: 'graphite' });
await P.reload();
await P.waitForSelector('.x-reveal', { timeout: 5000 }).catch(() => undefined);
await P.keyboard.press('Escape');
await P.waitForSelector('#onb-limits');
await P.getByRole('button', { name: 'Continue' }).click();
await P.waitForSelector('#onb-choose');
// A fresh wallet (synthetic password, never funded). Its words are never revealed or captured.
await P.getByRole('button', { name: /Create a new wallet/ }).click();
await P.getByTestId('w-new-start').click();
await P.getByTestId('w-pass').fill(PASS);
await P.getByTestId('w-pass2').fill(PASS);
await P.getByTestId('w-new-create').click();
await P.getByTestId('w-new-words').waitFor({ timeout: 60_000 });
await P.getByTestId('w-new-written').click();
await P.getByTestId('w-quiz').waitFor();
await P.getByRole('button', { name: "I'll do it later" }).click();
await P.getByTestId('w-new-finish').click();
await P.getByTestId('home').waitFor();

// Number screens in demo mode: every figure is the built-in example data and keeps its DEMO stamp.
await msg('demo.set', { enabled: true });
await P.goto(U('popup.html'));
await ready(P);
await P.getByTestId('home').waitFor();
if (!(await P.locator('.om-stamp--demo').count())) throw new Error('demo state not reached (no DEMO stamp on home)');
await snap(P, 'home', 1500);
await tab('privacy');
await snap(P, 'privacy', 1200);
await more('vault');
await snap(P, 'vault', 1200);
await more('bridge');
await P.getByText(/Compare ways/).first().waitFor({ timeout: 25_000 }).catch(() => undefined);
await snap(P, 'bridge', 1200);
await msg('demo.set', { enabled: false });

// The approval window: a local test site (access pre-granted in this test build only) asks the wallet to connect.
const S = await ctx.newPage();
await S.goto(U('dashboard.html#/sites'));
await S.getByLabel('Add a site').fill(`http://127.0.0.1:${PORT}`);
await S.getByRole('button', { name: 'Continue' }).click();
await S.getByRole('button', { name: 'Ask the browser' }).click();
await S.waitForSelector('text=Remove access', { timeout: 10_000 });
await S.close();
const dapp = await ctx.newPage();
dapp.on('pageerror', (e) => errors.push(`dapp: ${e.message}`));
await dapp.goto(`http://127.0.0.1:${PORT}/wallet-dapp`);
await dapp.waitForFunction(() => window.__providers.some((p) => p.info.rdns === 'tech.omegavault.wallet'), null, { timeout: 15_000 });
const winP = ctx.waitForEvent('page');
await dapp.evaluate(() => window.__connect());
const win = await winP;
win.on('pageerror', (e) => errors.push(`approval: ${e.message}`));
await win.setViewportSize({ width: 380, height: 600 });
await win.getByTestId('w-approve').waitFor({ timeout: 20_000 });
await snap(win, 'approval', 1200);
await win.close().catch(() => undefined);
await ctx.close();
server.close?.();
if (errors.length) console.log('page errors:', errors.slice(0, 8));

// ---------------------------------------------------------------------------------------------------------------
// 2. Compose at 1× on the Omega Glass background (dark theme tokens).
// ---------------------------------------------------------------------------------------------------------------
const svgRaw = readFileSync(join(repo, 'packages/design/assets/brand/omega-logo-official-traced.svg'), 'utf8');
/** The official mark without its paper background, filled with `color`. */
const logo = (color) => svgRaw.replace(/<\?xml[^>]*>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<rect[^>]*\/>/, '').replace(/fill="#1B1B1A"/, `fill="${color}"`).replace(/ width="1254" height="1254"/, ' width="100%" height="100%" aria-hidden="true"');
const BG = '#0a0b0d', TEXT = '#f4f4f6', TEXT2 = 'rgba(244,244,246,.68)', TEXT3 = 'rgba(244,244,246,.46)', SIGNAL = '#e8a33a';
const FONT = `-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;
const MONO = `ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace`;
const b64 = (p) => `data:image/png;base64,${readFileSync(p).toString('base64')}`;
const field = (w, h) => `
  <div style="position:absolute;inset:0;background:${BG}"></div>
  <div style="position:absolute;width:${w * 0.7}px;height:${w * 0.7}px;left:-${w * 0.18}px;top:-${w * 0.32}px;border-radius:50%;background:radial-gradient(closest-side,rgba(98,112,255,.20),transparent)"></div>
  <div style="position:absolute;width:${w * 0.6}px;height:${w * 0.6}px;right:-${w * 0.2}px;bottom:-${w * 0.34}px;border-radius:50%;background:radial-gradient(closest-side,rgba(255,180,90,.10),transparent)"></div>
  <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:24px 24px;-webkit-mask-image:linear-gradient(135deg,#000,transparent 60%)"></div>
  <div style="position:absolute;width:${h * 1.15}px;height:${h * 1.15}px;right:-${h * 0.25}px;top:-${h * 0.1}px;opacity:.045;transform:rotate(-8deg)">${logo(TEXT)}</div>`;
const glassFrame = (name, w, h, radius = 30) => `<div style="flex:none;width:${w}px;height:${h}px;border-radius:${radius}px;overflow:hidden;border:1px solid rgba(255,255,255,.14);box-shadow:0 1px 0 rgba(255,255,255,.12) inset,0 30px 80px -20px rgba(0,0,0,.75),0 8px 24px -8px rgba(0,0,0,.6)"><img src="${b64(join(raw, `${name}.png`))}" width="${w}" height="${h}" alt="" style="display:block"></div>`;
const kickerCss = `font:600 13px/1 ${MONO};letter-spacing:.12em;text-transform:uppercase;color:${TEXT3}`;
const note = (text) => `<span style="display:inline-flex;align-items:center;gap:8px;padding:7px 13px;border-radius:999px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);font:600 14px/1 ${FONT};color:${TEXT2}"><span style="width:8px;height:8px;border-radius:50%;background:${SIGNAL}"></span>${text}</span>`;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
const render = async (html, w, h, file, { transparent = false } = {}) => {
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0} body{position:relative;width:${w}px;height:${h}px;overflow:hidden;font-family:${FONT};color:${TEXT};-webkit-font-smoothing:antialiased;background:${transparent ? 'transparent' : BG}}
  </style></head><body>${transparent ? '' : field(w, h)}<div style="position:absolute;inset:0">${html}</div></body></html>`, { waitUntil: 'load' });
  await page.screenshot({ path: join(out, file), clip: { x: 0, y: 0, width: w, height: h }, omitBackground: transparent });
};

/** One real screen per slide: caption on the left, the popup (380×600, captured at 2×) shown at 1.2× on the right. */
const slide = (kicker, title, body, shot, foot) => `
  <div style="display:grid;grid-template-columns:600px 1fr;height:800px">
    <div style="padding:84px 0 64px 80px;display:flex;flex-direction:column;gap:22px">
      <div style="width:58px;height:58px">${logo(TEXT)}</div>
      <div style="${kickerCss};margin-top:22px">${kicker}</div>
      <h1 style="font:750 50px/1.05 ${FONT};letter-spacing:-.03em">${title}</h1>
      <p style="font:400 21px/1.5 ${FONT};color:${TEXT2};max-width:480px">${body}</p>
      <div style="margin-top:auto">${foot ? note(foot) : ''}</div>
    </div>
    <div style="display:flex;align-items:center;justify-content:center;padding-right:40px">${glassFrame(shot, 456, 720, 34)}</div>
  </div>`;

const DEMO = 'Example numbers, marked DEMO in the app';
const shots = [
  ['screenshot-1-home.png', slide('Wallet for Robinhood Chain', 'Your balances, checked', 'ETH, stablecoins and tokens with where each number came from. Anything that needs a look comes first.', 'home', DEMO)],
  ['screenshot-2-bridge.png', slide('Swap and bridge', 'Know the route before you move', 'Swaps show the price, the least you get and the fee first. For bridging, the official bridge and faster routes are side by side.', 'bridge', DEMO)],
  ['screenshot-3-privacy.png', slide('Privacy', 'Private sends and withdrawals', 'Privacy pools with proofs made on this computer. You see what stays public and what does not before you act.', 'privacy', DEMO)],
  ['screenshot-4-vault.png', slide('Vaults', 'A vault your devices approve', 'Money in an Omega vault on Robinhood Chain moves only when your own devices approve it.', 'vault', DEMO)],
  ['screenshot-5-approval.png', slide('Sites you allow', 'Nothing is signed without you', 'Every site connection, message and transaction opens an OMEGA window. You approve or reject it there.', 'approval', 'Local test site; nothing was signed')],
];
for (const [file, html] of shots) await render(html, 1280, 800, file);

// Promo tiles: brand plus the single purpose, no claims beyond it.
const TAG = 'Checked before you sign';
await render(`
  <div style="height:280px;display:grid;grid-template-columns:128px 1fr;align-items:center;padding:0 34px;gap:28px">
    <div style="width:128px;height:128px">${logo(TEXT)}</div>
    <div><div style="font:800 42px/1 ${FONT};letter-spacing:.06em">OMEGA</div>
    <div style="font:500 19px/1.3 ${FONT};margin-top:12px;color:${TEXT2}">Wallet for Robinhood Chain</div>
    <div style="font:600 11px/1.4 ${MONO};letter-spacing:.1em;text-transform:uppercase;margin-top:14px;color:${TEXT3}">${TAG}</div></div>
  </div>`, 440, 280, 'promo-small-440x280.png');
await render(`
  <div style="height:560px;display:grid;grid-template-columns:220px 1fr 360px;align-items:center;gap:56px;padding:0 72px;overflow:hidden">
    <div style="width:220px;height:220px">${logo(TEXT)}</div>
    <div><div style="${kickerCss};margin-bottom:20px">Browser extension · Robinhood Chain</div>
      <div style="font:780 72px/.98 ${FONT};letter-spacing:-.035em">Look before<br>you sign.</div>
      <div style="font:400 22px/1.45 ${FONT};margin-top:22px;max-width:520px;color:${TEXT2}">Swap, send and connect to sites, with every transaction checked before you approve it.</div></div>
    <div style="align-self:end;transform:translateY(64px)">${glassFrame('home', 340, 537)}</div>
  </div>`, 1400, 560, 'marquee-1400x560.png');

// Store icons from the official icon master (@omega/design markSvg, the same source as public/icons/).
const tile = (px) => markSvg({ grid: 7, ink: '#E9E6DE', background: '#121313' }).replace('<svg', `<svg width="${px}" height="${px}"`);
await render(`<div style="position:absolute;left:16px;top:16px;width:96px;height:96px;border-radius:20px;overflow:hidden">${tile(96)}</div>`, 128, 128, 'store-icon-128.png', { transparent: true });
await render(`<div style="position:absolute;inset:0;border-radius:12px;overflow:hidden">${tile(64)}</div>`, 64, 64, 'amo-icon-64.png', { transparent: true });
await browser.close();

if (!argv.includes('--keep-raw')) rmSync(raw, { recursive: true, force: true });
rmSync(dist, { recursive: true, force: true });
rmSync(`${dist}.SHA256SUMS`, { force: true });
const files = [...shots.map(([f]) => f), 'promo-small-440x280.png', 'marquee-1400x560.png', 'store-icon-128.png', 'amo-icon-64.png'];
writeFileSync(join(out, 'README.txt'), `Generated by apps/extension/scripts/store-shots.mjs from the real extension (fresh synthetic wallet, demo data on the number screens, a local test site for the approval window). Do not edit by hand.\n${files.join('\n')}\n`);
console.log(`store assets → ${out}\n  ${files.join('\n  ')}`);
