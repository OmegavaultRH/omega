// Renders the Omega mark to PNG icons with Playwright (headless Chromium screenshot of the SVG master).
// Output: assets/icons/{paper,graphite,transparent}/omega-<size>.png for the extension and mobile.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { markSvg, bodyForSize, gridForSize } from '../src/brand/mark.ts';
import { color } from '../src/tokens/color.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
function loadPlaywright() {
  for (const base of [`${here}../`, `${repo}design/prototypes/tools/`]) {
    try { return createRequire(base + 'package.json')('playwright'); } catch {}
  }
  throw new Error('playwright not found');
}
const { chromium } = loadPlaywright();
const SIZES = [16, 32, 48, 128, 192, 512];
const SETS = {
  paper: { ink: color.paper.ink, background: color.paper.paper },
  graphite: { ink: color.graphite.ink, background: color.graphite.paper },
  transparent: { ink: color.paper.ink },
};
const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
const outBase = `${here}../assets/icons/`;
const manifest = [];
for (const [set, c] of Object.entries(SETS)) {
  mkdirSync(outBase + set, { recursive: true });
  for (const size of SIZES) {
    // App-icon sizes (≥192) keep the lattice inside the maskable safe zone.
    const padding = size >= 192 ? 1.9 : size <= 16 ? 0.3 : 0.6;
    const svg = markSvg({ grid: gridForSize(size), body: bodyForSize(size), ink: c.ink, ...(c.background ? { background: c.background } : {}), padding });
    writeFileSync(`${outBase}${set}/omega-${size}.svg`, svg);
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" shape-rendering="crispEdges" `)}</body></html>`);
    const file = `${outBase}${set}/omega-${size}.png`;
    await page.locator('svg').screenshot({ path: file, omitBackground: !c.background });
    manifest.push(`${set}/omega-${size}.png`);
  }
}
writeFileSync(outBase + 'manifest.json', JSON.stringify({ generatedBy: 'packages/design/scripts/icons.mjs', source: 'src/brand/mark.ts', files: manifest }, null, 2));
await browser.close();
console.log(`wrote ${manifest.length} icons to ${outBase}`);
