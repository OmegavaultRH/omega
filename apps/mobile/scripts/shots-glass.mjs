/**
 * Omega Glass screenshots of the WEB PREVIEW (react-native-web), in light and dark, at 390×844 @2x.
 * For design review of the web preview; native screenshots come from device or simulator builds.
 *
 *   npx expo export --platform web --output-dir dist-web && node scripts/shots-glass.mjs [name…]
 *
 * Serves dist-web on 127.0.0.1:3295 (PORT env to override). Synthetic data only: demo mode, or a wallet created in
 * the browser by the real create flow with a throwaway password (memory only on web, gone when the page closes).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';

const root = path.resolve(import.meta.dirname, '..', 'dist-web');
const out = path.resolve(import.meta.dirname, '..', 'shots', 'glass');
fs.mkdirSync(out, { recursive: true });
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(root, u);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
const PORT = Number(process.env.PORT ?? 3295);
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const base = `http://127.0.0.1:${PORT}`;

const demo = (over = {}) => ({ v: 1, onboarded: true, mode: 'demo', demoScenario: 'demo', ...over });
const none = { v: 1, onboarded: true, mode: 'none' };
const PW = 'synthetic-preview-pass-1';

/** Each shot: route + seeded state + optional steps. `wallet: true` runs the real create flow first. */
export const SHOTS = [
  { name: 'home-demo', path: '/?scenario=demo', state: demo() },
  { name: 'home-risk', path: '/?scenario=risk', state: demo({ demoScenario: 'risk' }) },
  { name: 'home-pending', path: '/?scenario=pending', state: demo({ demoScenario: 'pending' }), scroll: 420 },
  { name: 'home-empty', path: '/', state: none },
  { name: 'onboarding', path: '/onboarding', state: { v: 1, onboarded: false, mode: 'none' } },
  { name: 'wallet-create', path: '/wallet/create', state: none },
  { name: 'wallet-password', path: '/wallet/create', state: none, steps: [{ click: 'Continue' }, { fill: ['Wallet password', 'abc'] }] },
  { name: 'wallet-import', path: '/wallet/import', state: none, steps: [{ fill: ['12 or 24 words, separated by spaces', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abou'] }] },
  // The phrase stays hidden in the screenshot (a throwaway phrase is still never published).
  { name: 'wallet-backup', path: '/wallet/create', state: none, wallet: 'stay' },
  { name: 'home-wallet', path: '/', state: none, wallet: true },
  { name: 'move-send', path: '/', state: none, wallet: true, steps: [{ tab: 'Send' }, { fill: ['Robinhood Chain address', '0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed'] }] },
  { name: 'sign-sheet', path: '/', state: none, wallet: true, steps: [{ tab: 'Send' }, { fill: ['Robinhood Chain address', '0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed'] }, { fill: ['Amount in ETH', '0.25'] }, { last: 'Review', wait: 2500 }] },
  // Full signing path with the synthetic RPC: review → password → hold to sign → broadcast → receipt.
  { name: 'sign-confirmed', path: '/', state: none, wallet: true, steps: [{ tab: 'Send' }, { fill: ['Robinhood Chain address', '0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed'] }, { fill: ['Amount in ETH', '0.25'] }, { last: 'Review', wait: 2500 }, { fillLast: ['Wallet password', PW] }, { hold: 'Hold to sign', wait: 9000 }] },
  { name: 'move-receive', path: '/', state: none, wallet: true, steps: [{ tab: 'Send' }, { last: 'Receive' }] },
  { name: 'wallet', path: '/', state: none, wallet: true, steps: [{ tab: 'More' }, { last: 'Account 1' }] },
  { name: 'settings-wallet', path: '/', state: none, wallet: true, steps: [{ tab: 'More' }, { last: 'Settings' }] },
  { name: 'swap', path: '/swap', state: demo() },
  { name: 'privacy', path: '/privacy', state: demo() },
  { name: 'more', path: '/more', state: demo() },
  { name: 'settings', path: '/settings', state: demo() },
  { name: 'security', path: '/security', state: demo({ demoScenario: 'risk' }) },
  { name: 'activity', path: '/activity', state: demo({ demoScenario: 'pending' }) },
  { name: 'bridge', path: '/bridge', state: demo() },
  { name: 'hoodlock', path: '/hoodlock?demo=1', state: demo() },
  { name: 'stealth', path: '/stealth?demo=1', state: demo() },
  { name: 'vault-create', path: '/vault/create', state: demo() },
  { name: 'pair-show', path: '/pair/show?demo=1', state: demo() },
  { name: 'send-review', path: '/send?demo=1&step=review', state: demo() },
  { name: 'risk', path: '/risk?id=f1', state: demo({ demoScenario: 'risk' }) },
  { name: 'rewards', path: '/rewards', state: demo() },
  { name: 'connect', path: '/connect', state: none },
];

const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const themes = process.argv.includes('--light') ? ['light'] : process.argv.includes('--dark') ? ['dark'] : ['light', 'dark'];
const exe = fs.readdirSync(path.join(os.homedir(), 'Library/Caches/ms-playwright')).find((d) => d.startsWith('chromium-'));
const browser = await chromium.launch({ executablePath: path.join(os.homedir(), 'Library/Caches/ms-playwright', exe, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') });
const errors = [];

/** Synthetic Robinhood Chain RPC for wallet shots: fixed block, 1.25 ETH, no tokens. Deterministic and offline. */
async function mockRpc(page) {
  const hex = (n) => '0x' + BigInt(n).toString(16);
  const answer = (m, params) => {
    switch (m) {
      case 'eth_chainId': return hex(4663);
      case 'eth_blockNumber': return hex(138_400_000);
      case 'eth_getBalance': return hex(1_250_000_000_000_000_000n);
      case 'eth_getTransactionCount': return '0x3';
      case 'eth_estimateGas': return hex(21000);
      case 'eth_gasPrice': return hex(10_000_000);
      case 'eth_maxPriorityFeePerGas': return hex(1_000_000);
      case 'eth_getBlockByNumber': return { number: hex(138_400_000), hash: '0x' + '11'.repeat(32), parentHash: '0x' + '22'.repeat(32), timestamp: hex(1_797_000_000), baseFeePerGas: hex(10_000_000), gasLimit: hex(30_000_000), gasUsed: '0x0', transactions: [], miner: '0x' + '00'.repeat(20), extraData: '0x', logsBloom: '0x' + '00'.repeat(256), difficulty: '0x0', nonce: '0x0000000000000000', sha3Uncles: '0x' + '33'.repeat(32), size: '0x0', stateRoot: '0x' + '44'.repeat(32), receiptsRoot: '0x' + '55'.repeat(32), transactionsRoot: '0x' + '66'.repeat(32), uncles: [] };
      case 'eth_sendRawTransaction': return '0x' + 'ab'.repeat(32);
      case 'eth_getTransactionReceipt': return { transactionHash: '0x' + 'ab'.repeat(32), transactionIndex: '0x0', blockHash: '0x' + '11'.repeat(32), blockNumber: hex(138_400_001), from: params?.[0] ? '0x' + '00'.repeat(20) : '0x' + '00'.repeat(20), to: '0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed', cumulativeGasUsed: hex(21000), gasUsed: hex(21000), effectiveGasPrice: hex(10_000_000), contractAddress: null, logs: [], logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2' };
      case 'eth_getTransactionByHash': return null;
      case 'eth_call': return String(params?.[0]?.data ?? '').startsWith('0x70a08231') ? '0x' + '0'.repeat(64) : '0x';
      default: return null;
    }
  };
  await page.route('https://rpc.mainnet.chain.robinhood.com/**', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: answer(r.method, r.params) });
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
  });
}

async function createWallet(page, stay) {
  await page.goto(base + '/wallet/create', { waitUntil: 'load' });
  await page.waitForTimeout(900);
  await page.getByText('Continue', { exact: true }).first().click();
  await page.waitForTimeout(400);
  await page.getByLabel('Wallet password', { exact: true }).fill(PW);
  await page.getByLabel('Type it again', { exact: true }).fill(PW);
  await page.getByText('Create wallet', { exact: true }).first().click();
  await page.getByText('Tap to reveal').first().waitFor({ timeout: 120_000 });
  if (stay) return;
  await page.getByText('Back up later', { exact: true }).first().click();
  await page.waitForTimeout(1200);
}

for (const s of SHOTS) {
  if (only.length && !only.includes(s.name)) continue;
  for (const theme of themes) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${s.name}/${theme}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errors.push(`${s.name}/${theme}: console ${m.text().slice(0, 200)}`));
    await page.addInitScript((st) => localStorage.setItem('omega.app.v1', JSON.stringify(st)), s.state);
    try {
      if (s.wallet) await mockRpc(page);
      if (s.wallet) await createWallet(page, s.wallet === 'stay');
      else await page.goto(base + s.path, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      for (const st of s.steps ?? []) {
        if (st.click) await page.getByText(st.click, { exact: true }).first().click();
        if (st.last) await page.getByText(st.last, { exact: true }).last().click();
        if (st.fillLast) await page.getByLabel(st.fillLast[0], { exact: true }).last().fill(st.fillLast[1]);
        if (st.hold) {
          const loc = page.getByRole('button', { name: st.hold }).last();
          await loc.scrollIntoViewIfNeeded();
          await page.waitForTimeout(300);
          const b = await loc.boundingBox();
          await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
          await page.mouse.down();
          await page.waitForTimeout(1300);
          await page.mouse.up();
        }
        if (st.tab) await page.getByRole('tab', { name: st.tab }).click();
        if (st.fill) await page.getByLabel(st.fill[0], { exact: true }).fill(st.fill[1]);
        await page.waitForTimeout(st.wait ?? 700);
      }
      if (s.scroll) {
        await page.mouse.move(195, 400);
        await page.mouse.wheel(0, s.scroll);
        await page.waitForTimeout(500);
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
