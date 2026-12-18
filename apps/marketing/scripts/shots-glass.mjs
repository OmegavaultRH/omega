// Omega Glass screenshots: every route in dark (default) and light, desktop 1440×900 and mobile 390×844, into
// shots/glass/. Home is shot chapter by chapter; other routes above the fold plus a full-page capture.
//   SITE=http://localhost:3160 node scripts/shots-glass.mjs [filter]
import { mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, BASE, OUT as SHOTS } from './pw.mjs';

const OUT = resolve(SHOTS, 'glass');
mkdirSync(OUT, { recursive: true });
const only = process.argv[2] ?? '';
const VIEWS = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } };
const THEMES = ['dark', 'light'];
const errors = [];
const browser = await chromium.launch();

async function open(w, theme, path, opts = {}) {
  const ctx = await browser.newContext({ viewport: VIEWS[w], deviceScaleFactor: opts.dpr ?? 1, reducedMotion: opts.reduce ? 'reduce' : 'no-preference' });
  await ctx.addInitScript((t) => { try { localStorage.setItem('omega.site.theme', t); } catch { /* */ } }, theme === 'light' ? 'paper' : 'graphite');
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(`${w} ${theme} ${path} ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::|CORS policy/.test(m.text())) errors.push(`${w} ${theme} ${path} ${m.text()}`); });
  await p.goto(BASE + path, { waitUntil: 'networkidle' });
  await p.waitForTimeout(opts.wait ?? 1800);
  return { ctx, p };
}
// Full-page captures render below-the-fold content at its resting state (scroll reveals would otherwise still be waiting).
const shot = async (p, name, full = false) => {
  if (full) await p.evaluate(() => { document.documentElement.dataset.motion = 'off'; });
  await p.screenshot({ path: resolve(OUT, `${name}.png`), fullPage: full });
};
const to = async (p, sel, off = 0) => {
  await p.evaluate(([s, o]) => { const el = document.querySelector(s); if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY + o); }, [sel, off]);
  await p.waitForTimeout(900);
};

const ROUTES = [
  ['lab', '/lab'], ['proof', '/proof'], ['token', '/token'], ['trust', '/trust'], ['status', '/status'], ['extension', '/extension'],
  ['privacy-policy', '/privacy-policy'], ['terms', '/terms'], ['legal-risk', '/legal/risk'], ['product-vaults', '/products/vaults'],
  ['product-qpp', '/products/quantum-privacy-pools'], ['notfound', '/does-not-exist'],
];

for (const theme of THEMES) for (const w of [1440, 390]) {
  const tag = `${w}-${theme}`;
  if (!only || 'home'.includes(only)) {
    const { ctx, p } = await open(w, theme, '/', { wait: 2600 });
    await shot(p, `home-${tag}`);
    if (w === 1440) {
      await p.mouse.move(1080, 430); await p.waitForTimeout(500); await shot(p, `home-${tag}-hover`);
      await p.evaluate(() => window.scrollTo(0, innerHeight * 0.7)); await p.waitForTimeout(1200); await shot(p, `home-${tag}-settled`);
    }
    for (const [sel, name, off] of [['#mechanics', 'mechanics', w === 1440 ? 330 : 0], ['#lab-door', 'labdoor', 0], ['#showroom', 'showroom', w === 1440 ? 700 : 0], ['#proof-door', 'proofdoor', 0], ['#trust-door', 'trustdoor', 0], ['.site-footer', 'footer', -200]]) {
      await to(p, sel, off); await shot(p, `home-${tag}-${name}`);
    }
    // a room, opened
    await to(p, '#mechanics', w === 1440 ? 330 : 400);
    await p.locator('.plan-room button').first().click(); await p.waitForSelector('.room-open'); await p.waitForTimeout(900);
    await to(p, '.room-open', -100); await shot(p, `home-${tag}-room`);
    // index dialog
    await p.evaluate(() => window.scrollTo(0, 0)); await p.waitForTimeout(400);
    await p.getByRole('button', { name: 'Index' }).click(); await p.waitForTimeout(700); await shot(p, `index-${tag}`);
    await ctx.close();
  }
  for (const [name, path] of ROUTES) {
    if (only && !name.includes(only)) continue;
    const { ctx, p } = await open(w, theme, path);
    await shot(p, `${name}-${tag}`);
    await shot(p, `${name}-${tag}-full`, true);
    await ctx.close();
  }
}
if (!only || 'reduced'.includes(only)) {
  const { ctx, p } = await open(1440, 'dark', '/', { reduce: true, wait: 800 });
  await shot(p, 'home-1440-dark-reduced');
  await ctx.close();
}
await browser.close();
console.log(`shots: ${readdirSync(OUT).length} files in ${OUT}`);
if (errors.length) { console.log('page errors:\n' + [...new Set(errors)].join('\n')); process.exitCode = 1; }
