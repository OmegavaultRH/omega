#!/usr/bin/env node
// Internal link check over the built portal (dist/). Every href starting with "/" or "#" in every HTML file must
// resolve to a built file, and every #fragment must match an id in the target page. Also checks that every
// manifest route was emitted and that sitemap URLs resolve. External links are counted, not fetched (no network).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, '../dist');
if (!existsSync(DIST)) { console.error('dist/ not found; run the build first'); process.exit(2); }

const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const htmlFiles = walk(DIST).filter((f) => f.endsWith('.html'));
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const idsCache = new Map();
const idsOf = (file) => {
  if (!idsCache.has(file)) idsCache.set(file, new Set([...readFileSync(file, 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => decode(m[1]))));
  return idsCache.get(file);
};
const fileFor = (path) => {
  const p = decodeURIComponent(path);
  if (p === '/' || p === '') return join(DIST, 'index.html');
  const direct = join(DIST, p);
  if (/\.[a-z0-9]+$/i.test(p)) return existsSync(direct) ? direct : null;
  const idx = join(DIST, p.replace(/\/$/, ''), 'index.html');
  return existsSync(idx) ? idx : null;
};

let internal = 0, external = 0, anchors = 0;
const broken = [];
const externals = new Set();
for (const f of htmlFiles) {
  const src = readFileSync(f, 'utf8');
  for (const m of src.matchAll(/\shref="([^"]*)"/g)) {
    const href = decode(m[1]);
    if (/^(https?:|mailto:)/i.test(href)) { external++; externals.add(href); continue; }
    if (href.startsWith('/') || href.startsWith('#')) {
      internal++;
      const [path, hash] = href.split('#');
      const target = path ? fileFor(path) : f;
      if (!target) { broken.push(`${relative(DIST, f)} → ${href} (no file)`); continue; }
      if (hash) {
        anchors++;
        if (target.endsWith('.html') && !idsOf(target).has(decodeURIComponent(hash))) broken.push(`${relative(DIST, f)} → ${href} (no #${hash})`);
      }
      continue;
    }
    if (href === '') { broken.push(`${relative(DIST, f)} → empty href`); continue; }
    broken.push(`${relative(DIST, f)} → ${href} (relative or unknown scheme)`);
  }
}

// Every manifest route must have been emitted.
const manifest = JSON.parse(readFileSync(resolve(here, '../src/generated/manifest.json'), 'utf8'));
for (const r of Object.keys(manifest.pages)) if (!fileFor(r)) broken.push(`manifest route ${r} not emitted`);
// Sitemap URLs map to files.
const sm = readFileSync(join(DIST, 'sitemap.xml'), 'utf8');
const smUrls = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
for (const p of smUrls) if (!fileFor(p)) broken.push(`sitemap ${p} has no file`);

console.log(`link check: ${htmlFiles.length} HTML files · ${internal} internal links (${anchors} with #fragment) · ${external} external links (${externals.size} unique, not fetched) · ${smUrls.length} sitemap URLs · ${Object.keys(manifest.pages).length} routes`);
if (broken.length) {
  console.error(`BROKEN (${broken.length}):`);
  for (const b of broken) console.error('  ' + b);
  process.exit(1);
}
console.log('link check: 0 broken');
