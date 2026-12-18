// Bundle sizes (gzip), LCP / CLS via PerformanceObserver, and idle animation frames (rAF callbacks while nobody
// interacts; target 0), at rest, off-screen and with the tab hidden.  node scripts/measure.mjs  (needs pnpm preview)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, BASE } from './pw.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../dist');
const kb = (n) => (n / 1024).toFixed(1) + ' kB';

// 1. bundle: what `/` downloads before any interaction (entry js + css), and the lazy chunks
const html = readFileSync(resolve(dist, 'index.html'), 'utf8');
const initial = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
const assets = readdirSync(resolve(dist, 'assets'));
const size = (f) => { const b = readFileSync(resolve(dist, 'assets', f)); return { raw: b.length, gz: gzipSync(b).length }; };
let iRaw = 0, iGz = 0;
for (const f of initial) { const s = size(f.replace('/assets/', '')); iRaw += s.raw; iGz += s.gz; }
const lazy = assets.filter((f) => f.endsWith('.js') && !initial.some((i) => i.endsWith(f))).map((f) => ({ f, ...size(f) })).sort((a, b) => b.gz - a.gz);
const fonts = assets.filter((f) => f.endsWith('.woff2'));
console.log(`initial js+css: ${kb(iRaw)} raw, ${kb(iGz)} gzip (${initial.length} files)`);
console.log(`lazy chunks: ${lazy.length}, largest ${lazy.slice(0, 4).map((l) => `${l.f.replace(/-[\w-]+\.js$/, '')} ${kb(l.gz)}`).join(', ')}`);
console.log(`fonts (woff2 files in dist): ${fonts.length}, ${kb(fonts.reduce((a, f) => a + statSync(resolve(dist, 'assets', f)).size, 0))}`);

// 2. runtime
const INIT = () => {
  window.__frames = 0; window.__timers = 0;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => { window.__frames++; cb(t); });
  const si = window.setInterval.bind(window);
  window.setInterval = (fn, ms, ...a) => si((...x) => { window.__timers++; fn(...x); }, ms, ...a);
  window.__lcp = 0; window.__cls = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
};
const browser = await chromium.launch();
const rows = [];
async function run(path, view, reduce, label) {
  const ctx = await browser.newContext({ viewport: view, reducedMotion: reduce ? 'reduce' : 'no-preference' });
  const p = await ctx.newPage();
  await p.addInitScript(INIT);
  const cdp = await ctx.newCDPSession(p);
  if (view.width < 500) { await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 }); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }); }
  await p.goto(BASE + path, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2600); // intro print is 1.1 s
  const read = () => p.evaluate(() => ({ f: window.__frames, t: window.__timers }));
  const a = await read(); await p.waitForTimeout(3000); const b = await read();
  const metrics = await p.evaluate(() => ({ lcp: Math.round(window.__lcp), cls: window.__cls }));
  // off-screen: scroll to the footer, wait, count
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await p.waitForTimeout(1200);
  const c = await read(); await p.waitForTimeout(3000); const d = await read();
  // hidden tab
  await p.evaluate(() => window.scrollTo(0, 0)); await p.waitForTimeout(800);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
  await p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await p.waitForTimeout(600); const e = await read(); await p.waitForTimeout(3000); const f = await read();
  rows.push({ label, path, lcp: metrics.lcp, cls: metrics.cls.toFixed(4), idleFrames3s: b.f - a.f, idleTimers3s: b.t - a.t, offscreenFrames3s: d.f - c.f, hiddenFrames3s: f.f - e.f });
  await ctx.close();
}
const D = { width: 1440, height: 900 }, M = { width: 390, height: 844 };
await run('/', D, false, 'home desktop');
await run('/', D, true, 'home desktop reduced');
await run('/', M, false, 'home mobile (4x CPU, slow 4G)');
await run('/lab', D, false, 'lab desktop');
await run('/proof', D, false, 'proof desktop');
await run('/trust', M, false, 'trust mobile (4x CPU, slow 4G)');
await browser.close();
console.table(rows);
