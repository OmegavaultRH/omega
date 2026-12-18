/**
 * WEB PREVIEW of the React Native screens (react-native-web), for design review only.
 * Native screenshots come from device or simulator builds, not from this preview.
 * Usage: npx expo export --platform web --output-dir dist-web && node scripts/shots.mjs [name…]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';

const root = path.resolve(import.meta.dirname, '..', 'dist-web');
const out = path.resolve(import.meta.dirname, '..', 'shots');
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(root, u);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Each shot seeds local state (onboarded, mode) through localStorage (AsyncStorage on web), then opens a route.
const seed = (over = {}) => ({ v: 1, onboarded: true, mode: 'demo', demoScenario: 'demo', ...over });
export const SHOTS = [
  { name: 'home-demo', path: '/?scenario=demo', state: seed() },
  { name: 'home-pending', path: '/?scenario=pending', state: seed({ demoScenario: 'pending' }) },
  { name: 'home-final', path: '/?scenario=final&proof=1', state: seed({ demoScenario: 'final' }), scroll: 330 },
  { name: 'home-risk', path: '/?scenario=risk', state: seed({ demoScenario: 'risk' }) },
  { name: 'home-text-view', path: '/?scenario=pending&text=1', state: seed({ demoScenario: 'pending' }) },
  { name: 'home-paper', path: '/?scenario=pending', state: seed({ demoScenario: 'pending' }), scheme: 'light' },
  { name: 'home-disconnected', path: '/', state: { v: 1, onboarded: true, mode: 'none' } },
  { name: 'tx-review-sheet', path: '/send?demo=1&step=review', state: seed() },
  { name: 'send-clipboard-warning', path: '/send?demo=1&step=recipient&poison=1', state: seed() },
  { name: 'risk-review', path: '/risk?id=f1', state: seed({ demoScenario: 'risk' }), click: 'Prepare revoke', scroll: 640 },
  { name: 'privacy-flow', path: '/privacy?step=visibility', state: seed() },
  { name: 'recovery-setup', path: '/vault/recovery', state: seed() },
  { name: 'pairing-show', path: '/pair/show?demo=1', state: seed() },
  { name: 'pairing-scan-permission', path: '/pair/scan', state: seed() },
  { name: 'onboarding', path: '/onboarding', state: { v: 1, onboarded: false, mode: 'none' } },
  { name: 'onboarding-choices', path: '/onboarding', state: { v: 1, onboarded: false, mode: 'none' }, click: 'SKIP' },
  { name: 'security', path: '/security', state: seed({ demoScenario: 'risk' }) },
  { name: 'activity', path: '/activity', state: seed({ demoScenario: 'pending' }) },
  { name: 'explore', path: '/explore', state: seed() },
  { name: 'swap', path: '/swap', state: seed() },
  { name: 'connect', path: '/connect', state: { v: 1, onboarded: true, mode: 'none' } },
  { name: 'profile', path: '/profile', state: seed() },
  { name: 'vault-create', path: '/vault/create', state: seed() },
  { name: 'wipe', path: '/wipe', state: seed() },
  { name: 'bridge-routes', path: '/bridge', state: seed() },
  { name: 'bridge-withdrawals', path: '/bridge?tab=withdraw', state: seed() },
  { name: 'hoodlock-demo', path: '/hoodlock?demo=1', state: seed(), click: 'Review withdrawal', scroll: 700 },
  { name: 'stealth-demo', path: '/stealth?demo=1', state: seed(), click: 'Create demo keys' },
  { name: 'privacy-actions', path: '/privacy?step=actions', state: seed() },
  { name: 'privacy-receive-code', path: '/privacy?step=code', state: seed() },
];

const only = process.argv.slice(2);
const exe = fs.readdirSync(path.join(os.homedir(), 'Library/Caches/ms-playwright')).find((d) => d.startsWith('chromium-'));
const browser = await chromium.launch({ executablePath: path.join(os.homedir(), 'Library/Caches/ms-playwright', exe, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') });
const errors = [];
for (const s of SHOTS) {
  if (only.length && !only.includes(s.name)) continue;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: s.scheme ?? 'dark', reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${s.name}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`${s.name}: console ${m.text().slice(0, 200)}`));
  await page.addInitScript((st) => localStorage.setItem('omega.app.v1', JSON.stringify(st)), s.state);
  await page.goto(base + s.path, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  if (s.click) {
    await page.getByText(s.click, { exact: true }).first().click();
    await page.waitForTimeout(400);
  }
  if (s.scroll) {
    await page.mouse.move(195, 400);
    await page.mouse.wheel(0, s.scroll);
    await page.waitForTimeout(400);
  }
  await page.screenshot({ path: path.join(out, `${s.name}.png`) });
  await ctx.close();
  console.log('shot', s.name);
}
await browser.close();
server.close();
if (errors.length) console.log('PAGE ERRORS:\n' + errors.join('\n'));
