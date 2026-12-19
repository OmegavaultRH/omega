#!/usr/bin/env node
/**
 * App icon, Android adaptive icon and splash images for the store builds, drawn from the official traced Omega mark
 * (packages/design/src/glass/mark.ts, the same paths the app draws in-app). Nothing is hand-drawn here: the script
 * only places that mark on Omega Glass colours (packages/design/src/glass/tokens.ts) at store sizes.
 *
 *   node scripts/gen-app-icons.mjs        (Playwright's Chromium, or Google Chrome as a fallback)
 *
 * Output (assets/):
 *   icon.png                    1024×1024, opaque RGB (no alpha): App Store / iOS app icon
 *   adaptive-icon.png           1024×1024, transparent: Android adaptive icon foreground (mark inside the 66/108 safe zone)
 *   adaptive-icon-mono.png      1024×1024, transparent, white: Android 13+ themed (monochrome) icon
 *   splash-icon.png             1024×1024, transparent, dark mark: splash on the light background
 *   splash-icon-dark.png        1024×1024, transparent, light mark: splash on the dark background
 * PNGs are encoded here (zlib) from the rendered pixels, so the store icon is written as colour type 2 (RGB, no alpha).
 */
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX, OMEGA_MARK_ASPECT } from '../../../packages/design/src/glass/mark.ts';
import { glassColors } from '../../../packages/design/src/glass/tokens.ts';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');
mkdirSync(out, { recursive: true });
const S = 1024;
const DARK_BG = glassColors.dark.bg; // #0a0b0d
const LIGHT_INK = glassColors.dark.text; // #f4f4f6
const DARK_INK = glassColors.light.text; // #0e0f12

/** The official mark, `width` px wide, centred on an S×S canvas. */
function svg({ ink, background, width }) {
  const h = width / OMEGA_MARK_ASPECT;
  const x = (S - width) / 2;
  const y = (S - h) / 2;
  const bg = background ? `<rect width="${S}" height="${S}" fill="${background}"/>` : '';
  const paths = OMEGA_MARK_PATHS.map((d) => `<path d="${d}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">${bg}<svg x="${x}" y="${y}" width="${width}" height="${h}" viewBox="${OMEGA_MARK_VIEWBOX}"><g transform="${OMEGA_MARK_TRANSFORM}" fill="${ink}">${paths}</g></svg></svg>`;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGBA pixels → PNG; `alpha: false` writes RGB (colour type 2). */
function png(rgba, w, h, alpha) {
  const ch = alpha ? 4 : 3;
  const raw = Buffer.alloc((w * ch + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * ch + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = y * (w * ch + 1) + 1 + x * ch;
      raw[d] = rgba[s];
      raw[d + 1] = rgba[s + 1];
      raw[d + 2] = rgba[s + 2];
      if (alpha) raw[d + 3] = rgba[s + 3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// Playwright's own Chromium if installed, else the system Chrome (the output does not depend on which one).
const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
const page = await browser.newPage();
/** Rasterise an SVG string to RGBA in the page (canvas), unpremultiplied. */
async function rasterise(svgText) {
  const data = await page.evaluate(async ({ svgText, S }) => {
    const img = new Image();
    img.src = 'data:image/svg+xml;base64,' + btoa(svgText);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, S, S);
    return Array.from(g.getImageData(0, 0, S, S).data);
  }, { svgText, S });
  return Uint8Array.from(data);
}

// Store icon: the mark on the dark Glass page, ~62 % wide (Apple masks the corners itself; no transparency allowed).
// Adaptive foreground: the mark's bounding box diagonal stays inside the 66 dp circle of the 108 dp canvas
// (width 440 px → diagonal ≈ 584 px < 0.61 × 1024 ≈ 626 px).
const jobs = [
  ['icon.png', { ink: LIGHT_INK, background: DARK_BG, width: 640 }, false],
  ['adaptive-icon.png', { ink: LIGHT_INK, width: 440 }, true],
  ['adaptive-icon-mono.png', { ink: '#ffffff', width: 440 }, true],
  ['splash-icon.png', { ink: DARK_INK, width: 1024 }, true],
  ['splash-icon-dark.png', { ink: LIGHT_INK, width: 1024 }, true],
];
for (const [name, opts, alpha] of jobs) {
  const rgba = await rasterise(svg(opts));
  writeFileSync(join(out, name), png(rgba, S, S, alpha));
  console.log('wrote', join('assets', name));
}
await browser.close();
