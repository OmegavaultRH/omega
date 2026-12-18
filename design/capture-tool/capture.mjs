// OMEGA internal design-research capture tool.
// Adapted (copied, not edited) from reference/capture-references.mjs.
// Output: design/captures/<slug>/ (gitignored, third-party copyrighted, internal research only).
//
// Usage:
//   node capture.mjs                         # all targets, default headless
//   node capture.mjs --only=igloo-inc,lusion # subset
//   node capture.mjs --swiftshader --only=... # retry WebGL-heavy sites with SwiftShader flags
//   node capture.mjs --no-video
import { chromium } from 'playwright';
import { readFile, mkdir, writeFile, rename, stat, appendFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const SWIFT = !!args.swiftshader;
const VIDEO = !args['no-video'];
const ONLY = args.only ? String(args.only).split(',') : null;
const CONCURRENCY = Number(args.concurrency ?? 3);
const SHOT_TIMEOUT = Number(args['shot-timeout'] ?? 15000);

const here = path.dirname(fileURLToPath(import.meta.url));
const omega = path.resolve(here, '../..');
const root = path.join(omega, 'design/captures');
const logPath = path.join(root, 'capture-log.md');
const manifestPath = path.join(root, `manifest${SWIFT ? '-swiftshader' : ''}.json`);
await mkdir(root, { recursive: true });

const refs = JSON.parse(await readFile(path.join(omega, 'reference/references.json'), 'utf8'));
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

// Build targets: live site when present; case-study page when the live site is missing.
// For the extra study directions (TE, watchOS, Activity rings, Phantom) capture both pages listed.
const EXTRA = new Set(['Teenage Engineering — OP-1 field', 'Apple — watchOS design', 'Apple — Activity rings', 'Phantom — extension onboarding']);
const targets = [];
for (const r of refs) {
  const slug = slugify(r.name);
  if (r.live) targets.push({ slug, name: r.name, kind: 'live', url: r.live });
  if (r.case && (!r.live || EXTRA.has(r.name) || args.cases)) targets.push({ slug: r.live ? `${slug}--case` : slug, name: r.name, kind: 'case', url: r.case });
}
// Supplementary (not in references.json): one compact browser/desktop tool for the 'compact tools' study direction.
targets.push({ slug: 'raycast', name: 'Raycast (supplementary: compact tool)', kind: 'live', url: 'https://www.raycast.com/' });
const WEBGL = new Set(['igloo-inc', 'lusion', 'active-theory', 'bruno-simon', 'messenger', 'immersive-garden']);
const run = targets.filter(t => !ONLY || ONLY.includes(t.slug));

const launchArgs = SWIFT ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] : [];
const browser = await chromium.launch({ headless: true, args: launchArgs });
const helperCtx = await browser.newContext();
const helper = await helperCtx.newPage();
await helper.setContent('<canvas id=c></canvas>');

async function imageStats(buf) {
  return helper.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.getElementById('c'); const w = 160, h = Math.round(160 * img.height / img.width);
    c.width = w; c.height = h; const x = c.getContext('2d'); x.drawImage(img, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data; let s = 0, s2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; s += l; s2 += l * l; n++; }
    const mean = s / n; return { mean: +mean.toFixed(1), sd: +Math.sqrt(s2 / n - mean * mean).toFixed(1) };
  }, buf.toString('base64'));
}

const COOKIE = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree|got it|ok|okay|i understand|accept & close)\s*$/i;
async function dismissCookies(page) {
  for (const frame of page.frames()) {
    try {
      const loc = frame.locator('button, a[role=button], [role=button], input[type=button], input[type=submit], span[class*=button], a[class*=button], div[class*=button]').filter({ hasText: COOKIE });
      const n = Math.min(await loc.count(), 5);
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (await el.isVisible({ timeout: 300 }).catch(() => false)) { await el.click({ timeout: 2000 }).catch(() => {}); return (await el.textContent().catch(() => '') || '').trim() || 'clicked'; }
      }
    } catch { /* detached frame etc. */ }
  }
  return null;
}

async function probe(page) {
  return page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl2 = !!c.getContext('webgl2'); const gl = gl2 || !!document.createElement('canvas').getContext('webgl');
    let renderer = '';
    try { const g = document.createElement('canvas').getContext('webgl'); const ext = g && g.getExtension('WEBGL_debug_renderer_info'); renderer = ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : ''; } catch {}
    return { webgl: gl, webgl2: gl2, renderer, canvases: document.querySelectorAll('canvas').length, title: document.title, docHeight: document.documentElement.scrollHeight };
  }).catch(e => ({ error: e.message }));
}

async function shot(page, file, rec) {
  const late = await dismissCookies(page).catch(() => null);
  if (late) { rec.notes.push(`late cookie banner dismissed before ${path.basename(file)} ("${late}")`); await page.waitForTimeout(700); }
  const buf = await page.screenshot({ path: file, timeout: SHOT_TIMEOUT });
  const st = await imageStats(buf).catch(() => null);
  rec.files.push({ file: path.relative(omega, file), ...st, flag: st && st.sd < 6 ? 'near-uniform frame (blank/black/loader?)' : undefined });
}

async function pointerSweep(page, w, h) {
  const pts = [[.5, .5], [.2, .3], [.8, .3], [.7, .7], [.3, .75], [.5, .45], [.62, .38]];
  for (const [x, y] of pts) { await page.mouse.move(w * x, h * y, { steps: 18 }); await page.waitForTimeout(250); }
}

async function captureDesktop(t, dir, rec) {
  const w = 1440, h = 900;
  const vdir = path.join(dir, '_video_tmp');
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, ...(args['desktop-ua'] ? { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' } : {}), ...(VIDEO ? { recordVideo: { dir: vdir, size: { width: 960, height: 600 } } } : {}) });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    rec.desktopStatus = res?.status();
    if (!res || res.status() >= 400) throw Error(`HTTP ${res?.status()}`);
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => rec.notes.push('desktop: load event >15s'));
    await page.waitForTimeout(6000);
    const c = await dismissCookies(page); if (c) { rec.notes.push(`desktop cookie banner dismissed ("${c}")`); await page.waitForTimeout(800); }
    rec.probe = await probe(page);
    await shot(page, path.join(dir, 'desktop-hero.png'), rec);
    await pointerSweep(page, w, h);
    await shot(page, path.join(dir, 'desktop-pointer.png'), rec);
    const stops = [1, 2.5, 4.5];
    let scrolled = 0;
    for (let i = 0; i < stops.length; i++) {
      const target = stops[i] * h;
      while (scrolled < target) { await page.mouse.wheel(0, 180); scrolled += 180; await page.waitForTimeout(90); }
      await page.waitForTimeout(1800);
      await shot(page, path.join(dir, `desktop-scroll-${i + 1}.png`), rec);
    }
    await page.mouse.move(w * .4, h * .5, { steps: 20 });
    await page.waitForTimeout(800);
  } catch (e) { rec.errors.push(`desktop: ${e.message.split('\n')[0]}`); }
  finally {
    const video = VIDEO ? page.video() : null;
    await ctx.close().catch(() => {});
    if (video) {
      try { const p = await video.path(); if (existsSync(p)) { const out = path.join(dir, 'desktop-motion.webm'); await rename(p, out); const s = await stat(out); rec.video = { file: path.relative(omega, out), mb: +(s.size / 1e6).toFixed(1) }; } }
      catch (e) { rec.errors.push(`video: ${e.message}`); }
      await rm(vdir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function captureMobile(t, dir, rec) {
  const w = 390, h = 844;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    rec.mobileStatus = res?.status();
    if (!res || res.status() >= 400) throw Error(`HTTP ${res?.status()}`);
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(6000);
    const c = await dismissCookies(page); if (c) { rec.notes.push(`mobile cookie banner dismissed ("${c}")`); await page.waitForTimeout(800); }
    await shot(page, path.join(dir, 'mobile-hero.png'), rec);
    for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 150).catch(() => {}); await page.waitForTimeout(80); }
    await page.evaluate(() => window.scrollBy(0, 300)).catch(() => {});
    await page.waitForTimeout(1800);
    await shot(page, path.join(dir, 'mobile-scroll.png'), rec);
  } catch (e) { rec.errors.push(`mobile: ${e.message.split('\n')[0]}`); }
  finally { await ctx.close().catch(() => {}); }
}

const results = [];
async function worker(queue) {
  while (queue.length) {
    const t = queue.shift();
    const dir = SWIFT ? path.join(root, t.slug, 'swiftshader-retry') : path.join(root, t.slug); await mkdir(dir, { recursive: true });
    const rec = { ...t, mode: SWIFT ? 'headless+swiftshader' : 'headless', webglHeavy: WEBGL.has(t.slug), files: [], errors: [], notes: [], at: new Date().toISOString() };
    const t0 = Date.now();
    await captureDesktop(t, dir, rec);
    await captureMobile(t, dir, rec);
    rec.seconds = Math.round((Date.now() - t0) / 1000);
    results.push(rec);
    console.log(`[${rec.mode}] ${t.slug}: ${rec.files.length} png, video=${rec.video ? 'yes' : 'no'}, errors=${rec.errors.length ? rec.errors.join(' | ') : 'none'}${rec.files.some(f => f.flag) ? ' FLAG near-uniform' : ''}`);
  }
}
const queue = [...run];
try { await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(queue))); }
finally { await browser.close(); }

let prev = [];
try { prev = JSON.parse(await readFile(manifestPath, 'utf8')); } catch {}
const merged = [...prev.filter(p => !results.some(r => r.slug === p.slug)), ...results];
await writeFile(manifestPath, JSON.stringify(merged, null, 2));
if (!existsSync(logPath)) await writeFile(logPath, '# Capture log\n\nInternal research only. Generated by `design/capture-tool/capture.mjs`. Every failure is recorded here.\n');
let md = `\n## Run ${new Date().toISOString()} — ${SWIFT ? 'headless + SwiftShader flags (`--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`)' : 'headless (default flags)'}\n\n| slug | url | HTTP d/m | PNGs | video | WebGL in page | flags / errors |\n|---|---|---|---|---|---|---|\n`;
for (const r of results.sort((a, b) => a.slug.localeCompare(b.slug))) {
  const flags = [...r.errors, ...r.notes, ...r.files.filter(f => f.flag).map(f => `${path.basename(f.file)}: ${f.flag} (sd ${f.sd})`)].join('; ') || 'ok';
  const gl = r.probe?.error ? 'probe failed' : r.probe ? `${r.probe.webgl ? 'webgl' : 'NO webgl'}${r.probe.webgl2 ? '2' : ''}, ${r.probe.canvases} canvas, ${r.probe.renderer || 'renderer n/a'}` : 'n/a';
  md += `| ${r.slug} | ${r.url} | ${r.desktopStatus ?? '-'} / ${r.mobileStatus ?? '-'} | ${r.files.length} | ${r.video ? `${r.video.mb} MB` : 'no'} | ${gl} | ${flags.replace(/\|/g, '/')} |\n`;
}
await appendFile(logPath, md);
console.log('done', results.length);
