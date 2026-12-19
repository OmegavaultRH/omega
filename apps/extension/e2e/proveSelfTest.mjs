#!/usr/bin/env node
/**
 * Privacy proving in a real browser (Playwright Chromium, the unpacked e2e extension): the extension downloads the
 * published proving keys (served locally from apps/web/public/privacy/keys), checks each against the pin built into
 * the extension, makes a PLONK ragequit proof in its prover worker (WebAssembly under the extension CSP) and verifies
 * it against the pinned verification key. No chain needed. The on-chain verifier accepts the same proofs (web e2e).
 * The circuit wasm must come from the extension's own files: any .wasm request to the network fails the run.
 *
 *   node e2e/proveSelfTest.mjs
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { startServer } from './server.mjs';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4519);
const dist = resolve(root, 'dist-prove');
execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_PRIVACY_RELAYER_URL: `http://127.0.0.1:${PORT}`, OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist } });
const server = await startServer(PORT);
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`] });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const P = await ctx.newPage();
P.on('worker', (w) => { console.log(`  worker started: ${w.url().slice(-60)}`); w.on('close', () => console.log('  worker closed')); });
const errors = [];
const remoteWasm = [];
ctx.on('request', (r) => /^https?:/.test(r.url()) && /\.wasm$/i.test(new URL(r.url()).pathname) && remoteWasm.push(r.url()));
server.on('request', (req) => /\.wasm(\?|$)/i.test(req.url ?? '') && remoteWasm.push(`server: ${req.url}`));
P.on('pageerror', (e) => errors.push(e.message));
P.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await P.goto(`chrome-extension://${extId}/dashboard.html#/privacy`);
await P.waitForFunction(() => typeof globalThis.__omegaProveSelfTest === 'function', null, { timeout: 60_000 });
const t0 = Date.now();
let out;
try {
  out = await Promise.race([P.evaluate(() => globalThis.__omegaProveSelfTest()), new Promise((_, rej) => setTimeout(() => rej(new Error('no proof after 8 minutes')), 480_000))]);
  console.log(`  ✓ proof made and verified in the extension — ${JSON.stringify(out)} (${Date.now() - t0} ms in total)`);
} catch (e) {
  console.log(`  ✗ proving failed — ${String(e?.message ?? e).split('\n')[0]}`);
}
if (errors.length) console.log(`  page errors: ${errors.slice(0, 5).join(' | ')}`);
if (remoteWasm.length) {
  console.log(`  ✗ circuit wasm was requested from the network: ${remoteWasm.join(', ')}`);
  out = undefined;
} else console.log('  ✓ no .wasm requested from the network (circuits read from the package)');
await ctx.close();
server.close();
process.exit(out ? 0 : 1);
