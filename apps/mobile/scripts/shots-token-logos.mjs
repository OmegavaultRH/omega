/**
 * Token logo screenshots of the WEB PREVIEW (react-native-web), light and dark, 390×844 @2x → shots/token-logos/.
 * Design review only: not evidence the native app runs.
 *
 *   npx expo export --platform web --output-dir dist-web && node scripts/shots-token-logos.mjs [dist dir]
 *
 * Offline and synthetic: the Robinhood Chain RPC and the Omega token-logo API are answered inside the browser
 * (made-up balances for a patterned watch address, two made-up tokens; the creator picture is
 * packages/tokens/fixtures/creator-sample.png). Nothing is signed or sent.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';

const appDir = path.resolve(import.meta.dirname, '..');
const root = path.resolve(process.argv[2] ?? path.join(appDir, 'dist-web'));
const out = path.join(appDir, 'shots', 'token-logos');
fs.mkdirSync(out, { recursive: true });
const fixture = fs.readFileSync(path.resolve(appDir, '../../packages/tokens/fixtures/creator-sample.png'));
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(root, u);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
const PORT = Number(process.env.PORT ?? 3296);
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const base = `http://127.0.0.1:${PORT}`;

const WATCH = '0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
// Synthetic tokens (patterned addresses): one with a creator picture, one that copies the USDG symbol.
const CREATOR = '0x5eed00000000000000000000000000000000c0de';
const LOOK = '0x5eed000000000000000000000000000000000bad';
const META = { [CREATOR]: { name: 'Pebble Club', symbol: 'PEBBLE' }, [LOOK]: { name: 'Global Dollar', symbol: 'USDG' } };

const hex = (n) => '0x' + BigInt(n).toString(16);
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const abiString = (s) => {
  const b = Buffer.from(s, 'utf8').toString('hex');
  return '0x' + word(32) + word(b.length / 2) + b.padEnd(Math.ceil(b.length / 64) * 64 || 64, '0');
};

async function mock(page) {
  const answer = (m, params) => {
    const call = params?.[0] ?? {};
    const to = String(call.to ?? '').toLowerCase();
    const data = String(call.data ?? '');
    switch (m) {
      case 'eth_chainId': return hex(4663);
      case 'eth_blockNumber': return hex(138_400_000);
      case 'eth_getBalance': return hex(1_250_000_000_000_000_000n);
      case 'eth_getCode': return META[String(params?.[0] ?? '').toLowerCase()] ? '0x6080604052' : '0x';
      case 'eth_getLogs': return [];
      case 'eth_call': {
        const meta = META[to];
        if (data.startsWith('0x70a08231')) return '0x' + word(meta ? 0 : to === USDG ? 1_234_560_000n : 420_000_000_000_000_000n);
        if (meta && data.startsWith('0x06fdde03')) return abiString(meta.name);
        if (meta && data.startsWith('0x95d89b41')) return abiString(meta.symbol);
        if (meta && data.startsWith('0x313ce567')) return '0x' + word(18);
        if (meta && data.startsWith('0x18160ddd')) return '0x' + word(10n ** 24n);
        return '0x';
      }
      default: return null;
    }
  };
  await page.route('https://rpc.mainnet.chain.robinhood.com/**', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: answer(r.method, r.params) });
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
  });
  await page.route('**/v1/token-logo/**', async (route) => {
    const addr = route.request().url().split('/').pop().toLowerCase();
    const cors = { 'access-control-allow-origin': '*' };
    if (addr === CREATOR) return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png' }, body: fixture });
    return route.fulfill({ status: 404, headers: { ...cors, 'content-type': 'application/json' }, body: '{"error":{"code":"not_found"}}' });
  });
}

const watch = { v: 1, onboarded: true, mode: 'watch', watch: { address: WATCH, chainId: 4663 } };
const demo = { v: 1, onboarded: true, mode: 'demo', demoScenario: 'demo' };
const SHOTS = [
  { name: 'balances', path: '/', state: watch, scroll: 380 },
  { name: 'swap', path: '/swap', state: demo },
  { name: 'swap-picker', path: '/swap', state: demo, steps: [{ last: 'Change' }], scroll: 420 },
  { name: 'swap-picker-creator', path: '/swap', state: demo, steps: [{ last: 'Change' }, { fill: ['Search or paste a token address', CREATOR], wait: 2500 }], scroll: 420 },
  { name: 'swap-picker-lookalike', path: '/swap', state: demo, steps: [{ last: 'Change' }, { fill: ['Search or paste a token address', LOOK], wait: 2500 }], scroll: 420 },
];

const only = process.argv.slice(3);
const exe = fs.readdirSync(path.join(os.homedir(), 'Library/Caches/ms-playwright')).find((d) => d.startsWith('chromium-'));
const browser = await chromium.launch({ executablePath: path.join(os.homedir(), 'Library/Caches/ms-playwright', exe, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') });
const errors = [];
for (const s of SHOTS) {
  if (only.length && !only.includes(s.name)) continue;
  for (const theme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${s.name}/${theme}: ${e.message}`));
    await page.addInitScript((st) => localStorage.setItem('omega.app.v1', JSON.stringify(st)), s.state);
    try {
      await mock(page);
      await page.goto(base + s.path, { waitUntil: 'load' });
      await page.waitForTimeout(2000);
      for (const st of s.steps ?? []) {
        if (st.last) await page.getByText(st.last, { exact: true }).last().click();
        if (st.fill) await page.getByLabel(st.fill[0], { exact: true }).fill(st.fill[1]);
        await page.waitForTimeout(st.wait ?? 900);
      }
      if (s.scroll) {
        await page.mouse.move(195, 400);
        await page.mouse.wheel(0, s.scroll);
        await page.waitForTimeout(600);
      }
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(out, `${s.name}-${theme}.png`) });
      console.log('shot', `${s.name}-${theme}`);
    } catch (e) {
      errors.push(`${s.name}/${theme}: ${String(e).split('\n')[0]}`);
    }
    await ctx.close();
  }
}
await browser.close();
server.close();
if (errors.length) console.log('PAGE ERRORS:\n' + [...new Set(errors)].join('\n'));
