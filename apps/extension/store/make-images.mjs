#!/usr/bin/env node
/**
 * Chrome Web Store images, rendered from the REAL built extension in demo state (no mock-ups):
 *   store/images/screenshot-{1..5}.png   1280×800 (store requirement: 1280×800 or 640×400)
 *   store/images/promo-small-440x280.png   small promo tile
 *   store/images/marquee-1400x560.png      marquee promo tile
 * Uses the same Playwright + unpacked-extension approach as e2e/run.mjs and e2e/shots-redesign.mjs. Demo state only:
 * every number on screen is the built-in synthetic demo data and carries its DEMO stamp; no real address is shown,
 * no wallet is created and no network is needed for the numbers (live reads that fail in demo are shown as the
 * product shows them). Captured at 2x and composed at 1x, in the Omega Glass look (packages/design/GLASS.md).
 *
 *   pnpm --filter @omega/extension build      (release build into dist/)
 *   node store/make-images.mjs                (reads dist/, writes store/images/)
 * Logo: the official modular-block Ω (omega-film/assets/branding/omega-logo-official-traced.svg, traced from
 * omega-logo-official.jpg). Pass --logo <svg> to use another copy.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const out = join(root, 'store', 'images');
const tmp = join(out, '.raw');
const argv = process.argv.slice(2);
const logoPath = argv.includes('--logo') ? argv[argv.indexOf('--logo') + 1] : resolve(root, '../../../omega-film/assets/branding/omega-logo-official-traced.svg');
if (!existsSync(join(dist, 'manifest.json'))) throw new Error('dist/ missing: run `pnpm --filter @omega/extension build` first');
if (!existsSync(logoPath)) throw new Error(`logo not found: ${logoPath} (pass --logo <svg>)`);
mkdirSync(tmp, { recursive: true });

// Brand: the official traced Ω, Omega Glass colours (packages/design/src/glass/tokens.css), system UI type.
const svgRaw = readFileSync(logoPath, 'utf8');
/** The mark without its paper background, filled with `color`. */
const logo = (color) => svgRaw.replace(/<\?xml[^>]*>/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<rect[^>]*\/>/, '').replace(/fill="#1B1B1A"/, `fill="${color}"`).replace(/ width="1254" height="1254"/, ' width="100%" height="100%" aria-hidden="true"');
const BG = '#0a0b0d', TEXT = '#f4f4f6', TEXT2 = 'rgba(244,244,246,.66)', TEXT3 = 'rgba(244,244,246,.44)', LIVE = '#34c77b';
const FONT = `-apple-system, BlinkMacSystemFont, 'SF Pro Display', system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;
const MONO = `ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace`;
const b64 = (p) => `data:image/png;base64,${readFileSync(p).toString('base64')}`;
/** The Glass field: dark page, soft light pools, a fine grid and the Ω watermark. */
const field = (w, h) => `
  <div style="position:absolute;inset:0;background:${BG}"></div>
  <div style="position:absolute;width:${w * 0.7}px;height:${w * 0.7}px;left:-${w * 0.18}px;top:-${w * 0.32}px;border-radius:50%;background:radial-gradient(closest-side,rgba(98,112,255,.20),transparent)"></div>
  <div style="position:absolute;width:${w * 0.6}px;height:${w * 0.6}px;right:-${w * 0.2}px;bottom:-${w * 0.34}px;border-radius:50%;background:radial-gradient(closest-side,rgba(255,180,90,.10),transparent)"></div>
  <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:24px 24px;-webkit-mask-image:linear-gradient(135deg,#000,transparent 60%)"></div>
  <div style="position:absolute;width:${h * 1.15}px;height:${h * 1.15}px;right:-${h * 0.25}px;top:-${h * 0.1}px;opacity:.05;transform:rotate(-8deg)">${logo(TEXT)}</div>`;
const glassFrame = (img, w, h, radius = 30) => `<div style="flex:none;width:${w}px;height:${h}px;border-radius:${radius}px;overflow:hidden;border:1px solid rgba(255,255,255,.14);box-shadow:0 1px 0 rgba(255,255,255,.12) inset,0 30px 80px -20px rgba(0,0,0,.75),0 8px 24px -8px rgba(0,0,0,.6)"><img src="${b64(join(tmp, img))}" width="${w}" height="${h}" alt="" style="display:block"></div>`;
const kickerCss = `font:600 13px/1 ${MONO};letter-spacing:.12em;text-transform:uppercase;color:${TEXT3}`;
const pill = (text) => `<span style="display:inline-flex;align-items:center;gap:8px;padding:7px 13px;border-radius:999px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);font:600 14px/1 ${FONT};color:${TEXT2}"><span style="width:8px;height:8px;border-radius:50%;background:${LIVE}"></span>${text}</span>`;

// 1. Drive the release build into demo state and capture raw surfaces (2x).
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  viewport: { width: 380, height: 600 },
  deviceScaleFactor: 2,
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const U = (p) => `chrome-extension://${new URL(sw.url()).host}/${p}`;
await ctx.waitForEvent('page', { timeout: 5000 }).then((p) => p.close()).catch(() => {});

const P = await ctx.newPage();
const errors = [];
P.on('pageerror', (e) => errors.push(e.message));
const msg = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `img_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
const ready = (p) => p.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
const snap = async (p, name, wait = 600) => {
  await p.waitForTimeout(wait);
  await p.screenshot({ path: join(tmp, `${name}.png`) });
};
await P.goto(U('popup.html'));
await ready(P);
await msg('settings.update', { theme: 'graphite' });
await P.reload();
await P.waitForSelector('.x-reveal', { timeout: 5000 }).catch(() => {});
await P.keyboard.press('Escape');
await P.waitForSelector('#onb-limits');
await P.getByRole('button', { name: 'Continue' }).click();
await P.waitForSelector('#onb-choose');
await P.getByRole('button', { name: /Explore the demo/ }).click();
await P.getByTestId('home').waitFor();
const stamps = await P.locator('.om-stamp--demo').count();
if (!stamps) throw new Error('demo state not reached (no DEMO stamps)');
const popupPair = async (theme) => {
  await msg('settings.update', { theme });
  await P.goto(U('popup.html'));
  await ready(P);
  await P.getByTestId('home').waitFor();
  await snap(P, `${theme}-home`, 1200);
  await P.getByTestId('home-alert-risk').click();
  await P.waitForSelector('.om-finding', { timeout: 10_000 }).catch(() => {});
  await snap(P, `${theme}-security`);
  await P.getByTestId('tab-more').click();
  await P.getByTestId('more-hoodlock').click();
  await snap(P, `${theme}-hoodlock`);
  await P.getByTestId('tab-more').click();
  await P.getByTestId('more-wallet').click();
  await snap(P, `${theme}-wallet`);
};
await popupPair('paper');
await popupPair('graphite');

const D = await ctx.newPage();
D.on('pageerror', (e) => errors.push(`dashboard: ${e.message}`));
await D.setViewportSize({ width: 1440, height: 900 });
const dash = async (hash, name, readySel) => {
  await D.goto(U(`dashboard.html#/${hash}`));
  await ready(D);
  await D.waitForSelector(readySel, { timeout: 15_000 }).catch(() => {});
  await D.waitForTimeout(1800);
  await D.screenshot({ path: join(tmp, `${name}.png`) });
};
await dash('security', 'dash-security', '.om-finding');
await dash('bridge', 'dash-bridge', 'main h1');
await dash('privacy', 'dash-privacy', 'main h1');
await ctx.close();
if (errors.length) console.log('page errors:', errors.slice(0, 8));

// 2. Compose at 1x (the 2x captures are scaled down, so text stays sharp).
const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
const render = async (html, w, h, file) => {
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0} body{position:relative;width:${w}px;height:${h}px;overflow:hidden;font-family:${FONT};color:${TEXT};-webkit-font-smoothing:antialiased;background:${BG}}
  </style></head><body>${field(w, h)}<div style="position:absolute;inset:0">${html}</div></body></html>`, { waitUntil: 'load' });
  await page.screenshot({ path: join(out, file), clip: { x: 0, y: 0, width: w, height: h } });
};

const popupSlide = (kicker, title, body, imgs) => `
  <div style="display:grid;grid-template-columns:470px 1fr;height:800px">
    <div style="padding:76px 0 64px 72px;display:flex;flex-direction:column;gap:22px">
      <div style="width:56px;height:56px">${logo(TEXT)}</div>
      <div style="${kickerCss};margin-top:18px">${kicker}</div>
      <h1 style="font:750 46px/1.06 ${FONT};letter-spacing:-.03em">${title}</h1>
      <p style="font:400 20px/1.5 ${FONT};color:${TEXT2}">${body}</p>
      <div style="margin-top:auto">${pill('Example numbers, marked DEMO in the app')}</div>
    </div>
    <div style="display:flex;gap:36px;align-items:center;justify-content:center;padding-right:24px">${imgs.map((i) => glassFrame(i, 360, 568)).join('')}</div>
  </div>`;
const dashSlide = (img, kicker, title) => `
  <div style="position:absolute;left:72px;top:58px;display:flex;align-items:center;gap:22px">
    <div style="width:52px;height:52px;flex:none">${logo(TEXT)}</div>
    <div><div style="${kickerCss};margin-bottom:10px">${kicker}</div><div style="font:750 34px/1.05 ${FONT};letter-spacing:-.025em">${title}</div></div>
  </div>
  <div style="position:absolute;left:80px;top:178px;width:1120px;height:700px;border-radius:22px;overflow:hidden;border:1px solid rgba(255,255,255,.14);box-shadow:0 1px 0 rgba(255,255,255,.12) inset,0 40px 90px -20px rgba(0,0,0,.8)">
    <img src="${b64(join(tmp, img))}" width="1120" height="700" alt="" style="display:block">
  </div>`;

await render(popupSlide('Look before you sign', 'Know what you have approved', 'Balances, locks and token approvals, each with where it came from and how fresh it is. The riskiest thing comes first, with what you can do about it.', ['graphite-home.png', 'graphite-security.png']), 1280, 800, 'screenshot-1.png');
await render(popupSlide('Built-in wallet, optional', 'A wallet that checks first', 'Create or import a wallet whose keys stay encrypted on this computer. Nothing is signed until you approve it in an OMEGA window. HoodLock locks are Live.', ['paper-wallet.png', 'paper-hoodlock.png']), 1280, 800, 'screenshot-2.png');
await render(dashSlide('dash-security.png', 'Full-page view · example numbers', 'Security checks for an address'), 1280, 800, 'screenshot-3.png');
await render(dashSlide('dash-bridge.png', 'Full-page view · example numbers', 'Bridges compared before you choose'), 1280, 800, 'screenshot-4.png');
await render(dashSlide('dash-privacy.png', 'Full-page view', 'Who can see what, before you act'), 1280, 800, 'screenshot-5.png');

// Promo tiles: brand only, no claims beyond the single purpose. The wallet signs, so never "read-only".
const TAG = 'Checked before you sign · nothing sent to OMEGA';
await render(`
  <div style="height:280px;display:grid;grid-template-columns:132px 1fr;align-items:center;padding:0 32px;gap:26px">
    <div style="width:132px;height:132px">${logo(TEXT)}</div>
    <div><div style="font:800 40px/1 ${FONT};letter-spacing:.06em">OMEGA</div>
    <div style="font:500 18px/1.3 ${FONT};margin-top:10px;color:${TEXT2}">Look before you sign on Robinhood Chain.</div>
    <div style="font:600 10.5px/1.4 ${MONO};letter-spacing:.08em;text-transform:uppercase;margin-top:14px;color:${TEXT3}">${TAG}</div></div>
  </div>`, 440, 280, 'promo-small-440x280.png');
await render(`
  <div style="height:560px;display:grid;grid-template-columns:220px 1fr 360px;align-items:center;gap:56px;padding:0 72px;overflow:hidden">
    <div style="width:220px;height:220px">${logo(TEXT)}</div>
    <div><div style="${kickerCss};margin-bottom:20px">Browser extension · Robinhood Chain</div>
      <div style="font:780 76px/.98 ${FONT};letter-spacing:-.035em">Look before<br>you sign.</div>
      <div style="font:400 22px/1.45 ${FONT};margin-top:22px;max-width:520px;color:${TEXT2}">Balances, approvals and quotes, a plain-language check of every transaction, and an optional built-in wallet.</div>
      <div style="font:600 12px/1 ${MONO};letter-spacing:.1em;text-transform:uppercase;margin-top:22px;color:${TEXT3}">${TAG}</div></div>
    <div style="align-self:end;transform:translateY(64px)">${glassFrame('graphite-home.png', 340, 537)}</div>
  </div>`, 1400, 560, 'marquee-1400x560.png');
await browser.close();
rmSync(tmp, { recursive: true, force: true });

const files = ['screenshot-1.png', 'screenshot-2.png', 'screenshot-3.png', 'screenshot-4.png', 'screenshot-5.png', 'promo-small-440x280.png', 'marquee-1400x560.png'];
writeFileSync(join(out, 'README.txt'), `Generated by store/make-images.mjs from the release build in demo state (${stamps} DEMO stamps on the popup home), redesigned Omega Glass UI.\n${files.join('\n')}\n`);
console.log(`store images → ${out}\n  ${files.join('\n  ')}`);
