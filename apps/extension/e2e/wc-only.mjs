#!/usr/bin/env node
// Quick standalone WalletConnect E2E (the full suite runs the same flow): builds the e2e flavour with a synthetic
// project id and a local relay, imports the public anvil test phrase (never funded, nothing is broadcast) and runs
// wc-flow.mjs.   node e2e/wc-only.mjs [--no-build]
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startRelay } from './wc-relay.mjs';
import { WC_E2E_PROJECT_ID, wcFlow } from './wc-flow.mjs';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, '.dist-wc');
const RELAY = Number(process.env.OMEGA_WC_RELAY_PORT ?? 4319);
const relayUrl = `ws://127.0.0.1:${RELAY}`;
const theme = process.env.OMEGA_THEME ?? 'paper';
const out = join(root, 'shots', 'wc', theme === 'graphite' ? 'dark' : 'light');
mkdirSync(out, { recursive: true });
if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_EXT_DIST: dist, VITE_WALLETCONNECT_PROJECT_ID: WC_E2E_PROJECT_ID, OMEGA_WC_RELAY_URL: relayUrl } });
}
const relay = startRelay(RELAY);
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`], viewport: { width: 380, height: 600 } });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const U = (p) => `chrome-extension://${extId}/${p}`;
await ctx.waitForEvent('page', { timeout: 4000 }).then((p) => p.close()).catch(() => undefined);
const P = await ctx.newPage();
const errors = [];
P.on('pageerror', (e) => errors.push(e.message));
sw.on('console', (m) => m.type() === 'error' && errors.push(`sw: ${m.text().slice(0, 200)}`));
const send = (p, type, payload = {}) => p.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `wc_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
await P.goto(U('popup.html'));
await send(P, 'onboarding.complete', { choice: 'skip' });
await send(P, 'settings.update', { theme });
const imp = await send(P, 'wallet.import', { password: 'synthetic wc e2e pass', kind: 'mnemonic', secret: 'test test test test test test test test test test test junk' });
if (!imp.ok) throw new Error(JSON.stringify(imp));
await P.reload();
const shot = (p, name) => p.screenshot({ path: join(out, `${name}.png`) });
const openWc = async (p) => {
  await p.getByTestId('tab-more').click();
  await p.getByTestId('more-wc').click();
  await p.getByTestId('wc').waitFor();
};
let code = 0;
try {
  console.log('  ✓', await wcFlow({ ctx, P, U, relayUrl, send, shot, openWc }));
} catch (e) {
  code = 1;
  console.log('  ✗', e.message);
  await P.screenshot({ path: join(out, 'fail.png') }).catch(() => undefined);
}
if (errors.length) console.log('errors:', errors.slice(0, 10));
console.log('relay log:', relay.log.length, 'messages');
await ctx.close();
await relay.close();
process.exit(code);
