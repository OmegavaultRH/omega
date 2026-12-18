// Usage: node shoot.mjs [filter...]   e.g. node shoot.mjs A-hero B
import {chromium} from 'playwright';
import {join, dirname} from 'node:path';
import {mkdirSync} from 'node:fs';
const root = join(dirname(new URL(import.meta.url).pathname), '..');
const out = join(root, 'shots'); mkdirSync(out, {recursive: true});
const dirs = {A: 'A-invisible-architecture', B: 'B-private-world', C: 'C-proof-machine'};
const surf = {
  hero: {vp: {width: 1440, height: 900}},
  extension: {vp: {width: 640, height: 760}, sel: '.popup-frame'},
  mobile: {vp: {width: 600, height: 980}, sel: '.phone-frame'},
};
const variants = [
  {name: 'demo', q: 'state=demo'},
  {name: 'risk', q: 'state=risk'},
  {name: 'reduced', q: 'state=pending', reduced: true},
];
const extra = process.argv.includes('--all') ? [{name: 'connected', q: 'state=connected'}, {name: 'pending', q: 'state=pending'}, {name: 'final', q: 'state=final'}] : [];
const filters = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const b = await chromium.launch();
for (const [k, d] of Object.entries(dirs)) for (const [s, cfg] of Object.entries(surf)) {
  const id = `${k}-${s}`;
  if (filters.length && !filters.some((f) => id.startsWith(f) || f === k)) continue;
  for (const v of [...variants, ...extra, ...(s === 'hero' ? [{name: 'narrow', q: 'state=final', vp: {width: 390, height: 844}}] : [])]) {
    const ctx = await b.newContext({viewport: v.vp || cfg.vp, deviceScaleFactor: 1, reducedMotion: v.reduced ? 'reduce' : 'no-preference'});
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
    await p.goto('file://' + join(root, d, s + '.html') + '?' + v.q);
    await p.waitForTimeout(v.reduced ? 300 : 1900);
    const file = join(out, `${id}-${v.name}.png`);
    if (cfg.sel && !v.vp) await p.locator(cfg.sel).screenshot({path: file}); else await p.screenshot({path: file});
    console.log(file.replace(root + '/', ''), errs.length ? 'ERRORS: ' + errs.join(' | ') : '');
    await ctx.close();
  }
}
await b.close();
