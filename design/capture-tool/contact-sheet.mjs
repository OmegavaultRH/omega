// Builds design/captures/<slug>/_sheet.jpg: desktop hero/scroll-1/2/3 (2x2) + mobile hero/scroll, for review.
import { chromium } from 'playwright';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = process.env.SHEET_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../captures');
const only = process.argv[2]?.split(',');
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<canvas id=c></canvas>');
for (const slug of (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name)) {
  if (only && !only.includes(slug)) continue;
  const dir = process.env.SHEET_SUB ? path.join(root, slug, process.env.SHEET_SUB) : path.join(root, slug);
  if (!existsSync(dir)) continue;
  const load = async f => existsSync(path.join(dir, f)) ? 'data:image/png;base64,' + (await readFile(path.join(dir, f))).toString('base64') : null;
  const imgs = { d0: await load('desktop-hero.png'), d1: await load('desktop-scroll-1.png'), d2: await load('desktop-scroll-2.png'), d3: await load('desktop-scroll-3.png'), m0: await load('mobile-hero.png'), m1: await load('mobile-scroll.png') };
  if (!Object.values(imgs).some(Boolean)) continue;
  const b64 = await page.evaluate(async ({ imgs, slug }) => {
    const c = document.getElementById('c'); c.width = 1900; c.height = 960; const x = c.getContext('2d');
    x.fillStyle = '#777'; x.fillRect(0, 0, c.width, c.height);
    const draw = async (src, dx, dy, dw, dh, label) => {
      x.fillStyle = '#333'; x.fillRect(dx, dy, dw, dh);
      if (src) { const i = new Image(); i.src = src; await i.decode(); x.drawImage(i, 0, 0, i.width, Math.min(i.height, i.width * dh / dw), dx, dy, dw, dh); }
      else { x.fillStyle = '#f55'; x.font = '24px sans-serif'; x.fillText('missing', dx + 20, dy + 40); }
      x.fillStyle = '#000'; x.fillRect(dx, dy, 150, 22); x.fillStyle = '#ff0'; x.font = '14px monospace'; x.fillText(label, dx + 4, dy + 16);
    };
    await draw(imgs.d0, 10, 10, 720, 450, 'desktop hero');
    await draw(imgs.d1, 740, 10, 720, 450, 'desktop scroll 1');
    await draw(imgs.d2, 10, 470, 720, 450, 'desktop scroll 2');
    await draw(imgs.d3, 740, 470, 720, 450, 'desktop scroll 3');
    await draw(imgs.m0, 1470, 10, 205, 444, 'mobile hero');
    await draw(imgs.m1, 1685, 10, 205, 444, 'mobile scroll');
    x.fillStyle = '#000'; x.font = 'bold 22px monospace'; x.fillText(slug, 1475, 940);
    return c.toDataURL('image/jpeg', 0.82).split(',')[1];
  }, { imgs, slug });
  await writeFile(path.join(dir, '_sheet.jpg'), Buffer.from(b64, 'base64'));
  console.log('sheet', slug);
}
await browser.close();
