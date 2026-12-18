// In-house accessibility audit (no network dependency). Runs in a real Chromium via the repo's cached Playwright.
// Checks, per route: accessible names on interactive elements, img alt, duplicate ids, <html lang>, exactly one h1,
// heading levels without skips, positive tabindex, and WCAG 2.x text contrast (AA: 4.5:1, large text 3:1).
// It is narrower than axe-core: no ARIA-validity rules, no landmark rules. Results: tests/a11y/report.json.
//
// usage: node tests/a11y/audit.mjs <baseUrl> <route> [<route> ...] [--name label] [--width 1440]
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../design/prototypes/tools/package.json'));
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const name = opt('--name', 'site');
const width = Number(opt('--width', '1440'));
const scheme = opt('--scheme', 'light'); // light | dark (prefers-color-scheme; themes that follow the system switch)
const [base, ...routes] = args;
if (!base || routes.length === 0) { console.error('usage: audit.mjs <baseUrl> <route>...'); process.exit(2); }

function audit() {
  const out = [];
  const push = (rule, el, detail) => out.push({ rule, detail, el: el ? (el.outerHTML || '').slice(0, 160) : '' });
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const hiddenFromAT = (el) => !!el.closest('[aria-hidden="true"], [hidden], [inert]');
  const accName = (el) => {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim(); if (t) return t; }
    const al = el.getAttribute('aria-label'); if (al && al.trim()) return al.trim();
    if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l && l.textContent.trim()) return l.textContent.trim(); }
    const wrap = el.closest('label'); if (wrap && wrap.textContent.trim()) return wrap.textContent.trim();
    const t = (el.innerText || el.textContent || '').trim(); if (t && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return t;
    const alt = el.querySelector?.('img[alt], svg[aria-label], [role="img"][aria-label]'); if (alt) return alt.getAttribute('alt') || alt.getAttribute('aria-label');
    const title = el.getAttribute('title'); if (title) return title;
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type) && el.value) return el.value;
    const ph = el.getAttribute('placeholder'); if (ph) return null; // placeholder is not a label
    return null;
  };

  if (!document.documentElement.lang) push('html-lang', null, 'missing <html lang>');

  for (const el of document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=option]')) {
    if (!visible(el) || hiddenFromAT(el)) continue;
    if (!accName(el)) push('name', el, `${el.tagName.toLowerCase()} has no accessible name`);
  }
  for (const img of document.querySelectorAll('img')) if (!img.hasAttribute('alt') && !hiddenFromAT(img)) push('img-alt', img, 'img without alt');
  const ids = new Map();
  for (const el of document.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) push('dup-id', null, `id "${id}" used ${n}×`);
  const h1 = [...document.querySelectorAll('h1')].filter((h) => !hiddenFromAT(h));
  if (h1.length !== 1) push('h1', null, `${h1.length} h1 elements`);
  let prev = 0;
  for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    if (hiddenFromAT(h)) continue;
    const lv = Number(h.tagName[1]);
    if (prev && lv > prev + 1) push('heading-skip', h, `h${prev} → h${lv}`);
    prev = lv;
  }
  for (const el of document.querySelectorAll('[tabindex]')) if (Number(el.getAttribute('tabindex')) > 0) push('tabindex', el, 'positive tabindex');

  // contrast
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; };
  const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const bgOf = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null; // hatch/gradients: cannot compute
      const c = parse(s.backgroundColor); if (c && c.a >= 0.99) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode; if (!t.textContent.trim()) continue;
    const el = t.parentElement; if (!el || seen.has(el) || !visible(el) || hiddenFromAT(el)) continue;
    if (el.closest('svg')) continue; // SVG text is checked visually
    seen.add(el);
    const s = getComputedStyle(el);
    // outline text (transparent fill + stroke): judge the stroke, which is what carries the glyph
    const stroke = parseFloat(s.webkitTextStrokeWidth || '0') >= 1 ? parse(s.webkitTextStrokeColor) : null;
    const fg = stroke ?? parse(s.color); const bg = bgOf(el); if (!fg || !bg) continue;
    const opacity = [...(function* () { for (let n = el; n; n = n.parentElement) yield Number(getComputedStyle(n).opacity); })()].reduce((a, b) => a * b, 1);
    if (opacity < 0.99) continue; // fading elements are transient
    const a = fg.a; const mix = { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) };
    const L1 = lum(mix), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const px = parseFloat(s.fontSize); const bold = Number(s.fontWeight) >= 700;
    const large = px >= 24 || (bold && px >= 18.66);
    const need = large ? 3 : 4.5;
    if (ratio < need - 0.01) push('contrast', el, `${ratio.toFixed(2)}:1 < ${need}:1 (${px}px "${t.textContent.trim().slice(0, 40)}")`);
  }
  return out;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: scheme === 'dark' ? 'dark' : 'light' });
const page = await ctx.newPage();
const results = {};
let total = 0;
for (const r of routes) {
  await page.goto(new URL(r, base).toString(), { waitUntil: 'networkidle' }).catch(() => {});
  await page.waitForTimeout(400);
  const issues = await page.evaluate(audit);
  results[r] = issues;
  total += issues.length;
  const by = issues.reduce((m, i) => ((m[i.rule] = (m[i.rule] ?? 0) + 1), m), {});
  console.log(`${name} ${r} @${width}: ${issues.length ? JSON.stringify(by) : 'clean'}`);
}
await browser.close();
const file = resolve(here, 'report.json');
const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
prev[`${name}@${width}`] = { at: new Date().toISOString(), base, results };
writeFileSync(file, JSON.stringify(prev, null, 2));
console.log(`${name}: ${total} issue(s) across ${routes.length} route(s)`);
