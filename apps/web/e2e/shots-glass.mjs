// Omega Glass screenshots: every route × light/dark × 1440/390 into shots/glass/. Usage:
//   node e2e/shots-glass.mjs [--no-build] [--only /swap,/] [--port 3291]
// Builds the devnet-mode app into e2e/.tmp/glass-dist and serves it with `vite preview` on a free 329x port.
// The mainnet RPC is answered by a tiny local stand-in (labeled: blockNumber advances, balances 0) so shots do not
// depend on the public network; nothing is ever broadcast.
import { spawn, execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { mockWalletScript } from './mocks.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const PORT = Number(arg('--port', process.env.OMEGA_WEB_E2E_PORT ?? 3291));
const OUT = `${ROOT}shots/glass`;
const DIST = 'e2e/.tmp/glass-dist';
const BASE = `http://127.0.0.1:${PORT}`;
const USER = '0x000000000000000000000000000000000000e2e1';
mkdirSync(OUT, { recursive: true });

export const GLASS_ROUTES = ['/', '/swap', '/send', '/receive', '/bridge', '/liquidity', '/vaults', '/security', '/rewards', '/activity', '/transparency', '/settings', '/help', '/fees', '/ceremony', '/admin/deploy', '/handoff', '/states', '/review/job_doesnotexist', '/nope'];
const only = arg('--only', null)?.split(',');
const themes = (arg('--themes', 'light,dark')).split(',');
const widths = (arg('--widths', '1440,390')).split(',').map(Number);

if (!args.includes('--no-build')) execSync(`npx vite build --mode devnet --outDir ${DIST} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore' });
const preview = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', DIST, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' });
const cleanup = () => { try { preview.kill('SIGTERM'); } catch {} };
process.on('exit', cleanup);
for (let i = 0; i < 150; i++) {
  try { if ((await fetch(`${BASE}/`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

let block = 138_400_000;
const rpc = (x) => {
  const r = { eth_chainId: '0x1237', eth_blockNumber: '0x' + (block += 3).toString(16), eth_getBalance: '0x2c68af0bb140000', eth_call: '0x' + '0'.repeat(64), eth_getCode: '0x', eth_getLogs: [], eth_gasPrice: '0x5f5e100', eth_estimateGas: '0x5208' }[x.method];
  return r === undefined ? { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: 'not in shot stand-in' } } : { jsonrpc: '2.0', id: x.id, result: r };
};

const browser = await chromium.launch();
const shots = [];
for (const theme of themes) {
  for (const width of widths) {
    const c = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, deviceScaleFactor: width > 600 ? 1 : 2 });
    await c.addInitScript({ content: mockWalletScript({ account: USER, chainId: '0x1237', mode: 'reject' }) });
    await c.addInitScript(`localStorage.setItem('omega.web.v1.settings', JSON.stringify(Object.assign(JSON.parse(localStorage.getItem('omega.web.v1.settings')||'{}'), { theme: '${theme === 'dark' ? 'graphite' : 'paper'}', transparency: '${args.includes('--lite') ? 'reduced' : 'full'}' })))`);
    await c.route('https://rpc.mainnet.chain.robinhood.com/**', async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
      let body = null;
      try { body = JSON.parse(route.request().postData() ?? 'null'); } catch {}
      if ((Array.isArray(body) ? body : [body]).some((x) => /send(Raw)?Transaction/.test(x?.method ?? ''))) return route.abort();
      return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(Array.isArray(body) ? body.map(rpc) : rpc(body ?? {})) });
    });
    await c.route('https://api.omegavault.tech/**', (r) => r.abort());
    const page = await c.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/`);
    if (width > 900) {
      await page.getByRole('button', { name: 'Connect wallet' }).first().click();
      await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
      await page.getByLabel('Connected wallet').waitFor();
    }
    if (args.includes('--states')) {
      const snap = async (n) => { const f = `${OUT}/state-${n}-${width}-${theme}.png`; await page.waitForTimeout(700); await page.screenshot({ path: f }); shots.push(f); };
      await page.goto(`${BASE}/swap`);
      await page.locator('h1').first().waitFor();
      await page.keyboard.press('Control+k');
      await snap('command-palette');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: /Notifications/ }).click();
      await snap('activity-drawer');
      await page.keyboard.press('Escape');
      if (width <= 900) {
        await page.getByRole('button', { name: 'More' }).click();
        await snap('more-sheet');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: /^Wallet/ }).click();
        await snap('wallet-sheet');
        await page.keyboard.press('Escape');
      }
      await page.getByTestId('swap-in').click();
      await snap('token-picker');
      await page.keyboard.press('Escape');
      continue;
    }
    for (const r of GLASS_ROUTES) {
      if (only && !only.includes(r)) continue;
      await page.goto(`${BASE}${r}`);
      await page.locator('h1').first().waitFor();
      await page.waitForTimeout(r === '/' ? 1800 : 1100);
      const name = r === '/' ? 'home' : r.slice(1).replace(/[/:]/g, '-');
      const file = `${OUT}/${name}-${width}-${theme}${args.includes("--lite") ? "-lite" : ""}.png`;
      if (width <= 600) {
        // Tall viewport instead of fullPage, so the fixed tab bar sits at the bottom of the image.
        const h = await page.evaluate(() => Math.min(3200, Math.max(844, document.documentElement.scrollHeight)));
        await page.setViewportSize({ width, height: h });
        await page.waitForTimeout(250);
        await page.screenshot({ path: file });
        await page.setViewportSize({ width, height: 844 });
      } else await page.screenshot({ path: file });
      shots.push(file);
    }
    if (errors.length) console.log('page errors', theme, width, errors);
    await c.close();
  }
}
await browser.close();
cleanup();
console.log(`${shots.length} shots in ${OUT}`);
process.exit(0);
