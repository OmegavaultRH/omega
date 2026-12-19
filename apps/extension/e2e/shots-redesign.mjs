#!/usr/bin/env node
/**
 * Screenshots of every screen of the redesigned extension, in light and dark, at popup (380×600) and side panel
 * (420×860) sizes → shots/redesign/. Uses a fresh profile per theme and a throwaway wallet made with a synthetic
 * password (never funded, never used anywhere). Read-only RPC; nothing is broadcast.
 *   node e2e/shots-redesign.mjs [--no-build] [--only=light|dark]
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, '.dist-shots');
const out = join(root, 'shots', 'redesign');
const PASS = 'synthetic screenshot pass 2026';
const WATCH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'; // public WETH contract on 4663 (not a person)

if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_EXT_DIST: dist, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: 'http://127.0.0.1:4417' } });
}
mkdirSync(out, { recursive: true });
const only = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
const themes = [['light', 'paper'], ['dark', 'graphite']].filter(([n]) => !only || n === only);
const log = [];

for (const [tname, theme] of themes) {
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
    viewport: { width: 380, height: 600 },
    deviceScaleFactor: 2,
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  const U = (p) => `chrome-extension://${extId}/${p}`;
  await ctx.waitForEvent('page', { timeout: 4000 }).then((p) => p.close()).catch(() => undefined);
  const P = await ctx.newPage();
  const errors = [];
  P.on('pageerror', (e) => errors.push(e.message));
  const msg = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `shot_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
  const shot = async (p, name, size) => {
    await p.waitForTimeout(450);
    const f = join(out, `${size}-${tname}-${name}.png`);
    await p.screenshot({ path: f });
    log.push(f);
  };
  const ready = (p) => p.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });

  await P.goto(U('popup.html'));
  await ready(P);
  await msg('settings.update', { theme });
  await P.reload();
  await P.waitForSelector('.x-reveal');
  await P.waitForTimeout(900);
  await shot(P, '01-welcome', 'popup');
  await P.keyboard.press('Escape');
  await P.waitForSelector('#onb-limits');
  await shot(P, '02-what-omega-does', 'popup');
  await P.getByRole('button', { name: 'Continue' }).click();
  await P.waitForSelector('#onb-choose');
  await shot(P, '03-start', 'popup');
  await P.getByRole('button', { name: /Create a new wallet/ }).click();
  await P.getByTestId('w-new-intro').waitFor();
  await shot(P, '04-wallet-new', 'popup');
  await P.getByTestId('w-new-start').click();
  await P.getByTestId('w-pass').fill(PASS);
  await P.getByTestId('w-pass2').fill(PASS);
  await shot(P, '05-wallet-password', 'popup');
  await P.getByTestId('w-new-create').click();
  await P.getByTestId('w-new-words').waitFor({ timeout: 60_000 });
  await shot(P, '06-wallet-words-hidden', 'popup');
  await P.getByTestId('w-new-written').click();
  await P.getByTestId('w-quiz').waitFor();
  await shot(P, '07-wallet-quiz', 'popup');
  await P.getByRole('button', { name: "I'll do it later" }).click();
  await P.getByTestId('w-new-done').waitFor();
  await shot(P, '08-wallet-ready', 'popup');
  await P.getByTestId('w-new-finish').click();
  await P.getByTestId('home').waitFor();
  await P.waitForTimeout(1500);
  await shot(P, '10-home-wallet', 'popup');
  await P.getByTestId('home-account').click().catch(() => undefined);
  await P.getByTestId('account-sheet').waitFor({ state: 'visible', timeout: 3000 }).catch(() => undefined);
  await shot(P, '11-accounts-sheet', 'popup');
  await P.keyboard.press('Escape');

  const tab = async (id) => {
    await P.getByTestId(`tab-${id}`).click();
    await P.waitForTimeout(300);
  };
  await tab('swap');
  await P.getByText(/You get at least|Couldn't get a price|Type an amount/).first().waitFor({ timeout: 25_000 }).catch(() => undefined);
  await shot(P, '20-swap', 'popup');
  await P.getByTestId('x-swap-out').click().catch(() => undefined);
  await P.waitForTimeout(400);
  await shot(P, '21-swap-token-picker', 'popup');
  await P.keyboard.press('Escape');
  await tab('pay');
  await shot(P, '30-send', 'popup');
  await P.getByTestId('pay-send-mode').getByRole('radio', { name: 'Privately' }).click();
  await shot(P, '31-send-private', 'popup');
  await P.getByTestId('pay-dir').getByRole('radio', { name: 'Receive' }).click();
  await shot(P, '32-receive', 'popup');
  await P.getByTestId('pay-recv-mode').getByRole('radio', { name: 'Privately' }).click();
  await P.waitForTimeout(800);
  await shot(P, '33-receive-private', 'popup');
  await tab('privacy');
  await shot(P, '40-privacy', 'popup');
  await P.getByTestId('privacy-pool').scrollIntoViewIfNeeded();
  await shot(P, '41-privacy-pool', 'popup');
  await tab('more');
  await shot(P, '50-more', 'popup');
  const more = async (testId, name, wait) => {
    await tab('more');
    await P.getByTestId(testId).click();
    if (wait) await P.getByText(wait).first().waitFor({ timeout: 25_000 }).catch(() => undefined);
    await shot(P, name, 'popup');
  };
  await more('more-bridge', '51-bridge', /Compare ways/);
  await more('more-hoodlock', '52-hoodlock', /Data from|Could not read|No active locks|Add your address/);
  await more('more-activity', '53-activity');
  await more('more-wallet', '54-wallet');
  await more('more-vault', '55-vault');
  await more('more-devicekey', '56-device-key');
  await more('more-security', '57-security', /Who can spend/);
  await more('more-settings', '58-settings');
  await more('more-wc', '60-walletconnect');

  // Watch a public address (live balances), then a send review and the signing sheet.
  await msg('watch.set', { address: WATCH, label: 'WETH contract' });
  await tab('home');
  await P.waitForFunction(() => /Updated|Can't load/.test(document.body.innerText), null, { timeout: 20_000 }).catch(() => undefined);
  await shot(P, '12-home-watch-live', 'popup');
  await tab('swap');
  await P.getByText('You get at least').first().waitFor({ timeout: 25_000 }).catch(() => undefined);
  await shot(P, '22-swap-quote', 'popup');
  // Scrolled: the content must blur away under the sticky title, never show through it.
  await P.evaluate(() => document.querySelector('.x-main')?.scrollTo(0, 240));
  await shot(P, '22b-swap-scrolled', 'popup');
  await P.evaluate(() => document.querySelector('.x-main')?.scrollTo(0, 0));
  await P.getByRole('button', { name: /Review swap/ }).click().catch(() => undefined);
  await P.waitForSelector('.om-review', { timeout: 10_000 }).catch(() => undefined);
  await shot(P, '23-review', 'popup');
  await P.getByRole('button', { name: 'Authorize' }).click().catch(() => undefined);
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  await shot(P, '24-sign-sheet', 'popup');
  await P.keyboard.press('Escape');

  // Demo mode home (risk alert).
  await msg('demo.set', { enabled: true });
  await tab('home');
  await shot(P, '13-home-demo', 'popup');
  await msg('demo.set', { enabled: false });

  // Locked wallet.
  await msg('wallet.lock');
  await tab('more');
  await P.getByTestId('more-wallet').click();
  await shot(P, '59-wallet-locked', 'popup');

  // Side panel size.
  const S = await ctx.newPage();
  S.on('pageerror', (e) => errors.push(`panel: ${e.message}`));
  await S.setViewportSize({ width: 420, height: 860 });
  await S.goto(U('sidepanel.html'));
  await ready(S);
  await S.waitForTimeout(1500);
  await shot(S, '10-home', 'panel');
  for (const [id, name] of [['swap', '20-swap'], ['pay', '30-send'], ['privacy', '40-privacy'], ['more', '50-more']]) {
    await S.getByTestId(`tab-${id}`).click();
    await S.waitForTimeout(id === 'swap' ? 2500 : 400);
    await shot(S, name, 'panel');
  }
  await S.getByTestId('more-settings').click();
  await shot(S, '58-settings', 'panel');
  await S.close();

  // Full page.
  const D = await ctx.newPage();
  await D.setViewportSize({ width: 1440, height: 900 });
  await D.goto(U('dashboard.html#/swap'));
  await ready(D);
  await D.waitForTimeout(2500);
  await shot(D, '90-dashboard', 'full');
  await D.close();

  if (errors.length) console.log(`[${tname}] page errors:`, errors.slice(0, 8));
  await ctx.close();
}
rmSync(dist, { recursive: true, force: true });
console.log(`${log.length} screenshots in ${out}`);
