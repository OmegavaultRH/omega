// Contrast (HTML text), animation-loop behaviour (idle / hidden), keyboard orbit, console errors.
import {chromium} from 'playwright';
import {join, dirname} from 'node:path';
import {writeFileSync} from 'node:fs';
const root = join(dirname(new URL(import.meta.url).pathname), '..');
const dirs = {A: 'A-invisible-architecture', B: 'B-private-world', C: 'C-proof-machine'};
const sizes = {hero: {width: 1440, height: 900}, extension: {width: 640, height: 760}, mobile: {width: 600, height: 980}};
const b = await chromium.launch();
const results = [];
for (const [k, d] of Object.entries(dirs)) for (const [s, vp] of Object.entries(sizes)) {
  const r = {id: `${k}-${s}`};
  for (const state of ['demo', 'risk', 'pending']) {
    const ctx = await b.newContext({viewport: vp});
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    const t0 = Date.now();
    await p.goto('file://' + join(root, d, s + '.html') + '?state=' + state + '&bar=0');
    r['load_ms_' + state] = Date.now() - t0;
    await p.waitForTimeout(2600);
    // contrast
    const c = await p.evaluate(() => {
      function parse(c) { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const v = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return {r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1}; }
      function lum(c) { const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); }
      function bgOf(el) { let stack = []; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); const bc = parse(cs.backgroundColor); if (bc && bc.a > 0) { stack.push(bc); if (bc.a >= 1) break; } } let out = {r: 255, g: 255, b: 255}; for (let i = stack.length - 1; i >= 0; i--) { const s = stack[i]; out = {r: s.r * s.a + out.r * (1 - s.a), g: s.g * s.a + out.g * (1 - s.a), b: s.b * s.a + out.b * (1 - s.a)}; } return out; }
      const fails = []; let min = 99, n = 0;
      const all = document.querySelectorAll('body *:not(script):not(style):not(svg):not(svg *):not(.proto-bar *):not(.frame-cap)');
      for (const el of all) {
        const txt = [...el.childNodes].filter((x) => x.nodeType === 3 && x.textContent.trim()).map((x) => x.textContent.trim()).join(' ');
        if (!txt) continue;
        const rect = el.getBoundingClientRect(); if (!rect.width || !rect.height) continue;
        const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
        if (el.closest('[hidden],[aria-hidden="true"],.sheet:not(.is-open),.sr-only,.om-live')) continue;
        const fg = parse(cs.color); if (!fg) continue; const bg = bgOf(el);
        const f = {r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a)};
        const L1 = lum(f), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
        const size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700; const large = size >= 24 || (bold && size >= 18.66);
        const need = large ? 3 : 4.5; n++;
        if (ratio < min) min = ratio;
        if (ratio < need) fails.push(`${ratio.toFixed(2)} "${txt.slice(0, 40)}" ${size}px`);
      }
      return {min: +min.toFixed(2), n, fails: fails.slice(0, 8)};
    });
    r['contrast_' + state] = c;
    // loop behaviour: frames during 1.5s idle, then while hidden
    const f0 = await p.evaluate(() => OMEGA.frames); await p.waitForTimeout(1500); const f1 = await p.evaluate(() => OMEGA.frames);
    await p.evaluate(() => { Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange')); });
    await p.waitForTimeout(80); const f1b = await p.evaluate(() => OMEGA.frames);
    await p.waitForTimeout(1000); const f2 = await p.evaluate(() => OMEGA.frames);
    r['idle_fps_' + state] = +((f1 - f0) / 1.5).toFixed(1); r['hidden_frames_' + state] = f2 - f1b;
    if (state === 'demo') {
      await p.evaluate(() => { Object.defineProperty(document, 'hidden', {configurable: true, get: () => false}); });
      // keyboard orbit
      await p.focus('[data-orbit][tabindex="0"]');
      const a = await p.evaluate(() => document.activeElement.dataset.orbit);
      await p.keyboard.press('ArrowRight'); const bb = await p.evaluate(() => document.activeElement.dataset.orbit);
      await p.keyboard.press('Enter'); await p.waitForTimeout(100);
      const open = await p.evaluate(() => OMEGA.open);
      r.keyboard = `${a} → ${bb}, Enter opens: ${open}`;
      // pointer reaction wakes the loop and settles again
      const box = await p.locator('.acore,.bcore,.cbed').first().boundingBox();
      const g0 = await p.evaluate(() => OMEGA.frames);
      await p.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.4, {steps: 8});
      await p.waitForTimeout(400); const g1 = await p.evaluate(() => OMEGA.frames);
      await p.mouse.move(5, 5); await p.waitForTimeout(2500); const g2 = await p.evaluate(() => OMEGA.frames); await p.waitForTimeout(1000); const g3 = await p.evaluate(() => OMEGA.frames);
      r.pointer = `frames on move ${g1 - g0}, still running 2.5s after leave: ${g3 - g2 > 0}`;
      const paint = await p.evaluate(() => (performance.getEntriesByName('first-contentful-paint')[0] || {}).startTime);
      r.fcp_ms = Math.round(paint || 0);
    }
    r.errors = (r.errors || []).concat(errs);
    await ctx.close();
  }
  results.push(r);
  console.log(JSON.stringify(r));
}
writeFileSync(join(root, 'shots', 'audit.json'), JSON.stringify(results, null, 2));
await b.close();
