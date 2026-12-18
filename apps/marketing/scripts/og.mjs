// OG images (1200x630) in Omega Glass, drawn as SVG + HTML and rendered to PNG with Playwright. Needs any page of the
// site served (the card HTML is routed in). Writes public/og/*.png; run `pnpm build` again so dist picks them up.
//   SITE=http://localhost:3160 node --experimental-strip-types scripts/og.mjs
import { mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, BASE } from './pw.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../public/og');
mkdirSync(out, { recursive: true });

import { OMEGA_MARK_PATHS, OMEGA_MARK_TRANSFORM, OMEGA_MARK_VIEWBOX } from '../../../packages/design/src/glass/mark.ts';

// Omega Glass, dark (the site's default theme): near-black field, two light pools, fine grid, the Ω faintly behind,
// and the arrival core (the Ω inside a round glass vault) on the right.
const bg = '#0a0b0d', text = '#f4f4f6', text2 = '#b4b5bd', text3 = '#9a9ba4', live = '#7aa2ff';
const markPaths = OMEGA_MARK_PATHS.map((d) => `<path d="${d}"/>`).join('');

function core({ settled = 1 }) {
  const S = 540, C = S / 2;
  const ticks = Array.from({ length: 120 }, (_, k) => {
    const a = (k / 120) * Math.PI * 2, major = k % 10 === 0, r0 = C * 0.9, r1 = major ? C * 0.96 : C * 0.93;
    return `<line x1="${C + Math.cos(a) * r0}" y1="${C + Math.sin(a) * r0}" x2="${C + Math.cos(a) * r1}" y2="${C + Math.sin(a) * r1}" stroke="${major ? text3 : 'rgba(255,255,255,.16)'}" stroke-width="${major ? 2 : 1.2}"/>`;
  }).join('');
  const cells = Array.from({ length: 46 }, (_, i) => {
    if ((i * 7) % 10 >= 6) return '';
    const a = (i / 46) * Math.PI * 2, r = C * 0.78, x = C + Math.cos(a) * r, y = C + Math.sin(a) * r;
    return `<rect x="${x - 7}" y="${y - 7}" width="14" height="14" rx="3.5" fill="none" stroke="${text3}" stroke-opacity=".6" stroke-width="1.3" transform="rotate(${(a * 180) / Math.PI} ${x} ${y})"/>`;
  }).join('');
  const w = 250, h = (727 * w) / 832;
  return `<div class="core">
    <div class="glow"></div>
    <svg class="rings" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">${ticks}${cells}
      <circle cx="${C}" cy="${C}" r="${C * 0.66}" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="1.4" stroke-dasharray="2 10" stroke-linecap="round"/>
      <circle cx="${C}" cy="${C}" r="${C * 0.66}" fill="none" stroke="${live}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="60 2000" transform="rotate(${120 + settled * 40} ${C} ${C})"/>
    </svg>
    <div class="disc"></div>
    <svg class="mark" width="${w}" height="${h}" viewBox="${OMEGA_MARK_VIEWBOX}"><g fill="${text}" transform="${OMEGA_MARK_TRANSFORM}">${markPaths}</g></svg>
  </div>`;
}

const CARDS = {
  home: { kicker: 'Nº 001 · In development', title: ['Quantum-ready', 'custody.'], line: 'Post-quantum vaults and private pools for digital assets.', art: core({}) },
  lab: { kicker: 'Nº 004 · Privacy Lab · simulation', title: ['Try privacy', 'first.'], line: 'Five exhibits. No wallet, no money, no network.', art: core({ settled: 0.3 }) },
  token: { kicker: 'Nº 008 · $OMEGA · on Pons', title: ['Lock $OMEGA.', 'Earn 50%.'], line: '50% of Omega’s product fees, to people who lock $OMEGA on HoodLock. Weekly. No earnings yet.', art: core({ settled: 0.6 }) },
  proof: { kicker: 'Nº 006 · Proof Machine', title: ['40 · 50 · 10', 'Nothing printed yet.'], line: 'Omega has no earnings yet. The machine prints only what the chain shows.', art: core({ settled: 0 }) },
};

const html = (k) => `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:1200px;height:630px;background:${bg};color:${text};overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display',system-ui,'Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased}
  .wrap{position:relative;width:1200px;height:630px;display:grid;grid-template-columns:640px 560px;align-items:center;
    background:radial-gradient(50% 60% at 8% 0%,rgba(88,72,170,.34),transparent 70%),radial-gradient(45% 55% at 92% 30%,rgba(36,92,140,.32),transparent 70%),radial-gradient(60% 50% at 40% 110%,rgba(120,80,64,.2),transparent 70%),${bg}}
  .grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:24px 24px;-webkit-mask-image:radial-gradient(120% 80% at 0% 0%,#000,transparent 65%)}
  .wm{position:absolute;right:-180px;top:40px;width:820px;opacity:.03;transform:rotate(-8deg)}
  .copy{position:relative;padding:0 0 0 72px}
  .k{display:inline-flex;align-items:center;gap:10px;height:34px;padding:0 16px 0 14px;border-radius:999px;font:650 14px ui-monospace,'SF Mono',Menlo,monospace;letter-spacing:.09em;text-transform:uppercase;color:${text2};background:rgba(32,33,40,.58);box-shadow:inset 0 0 0 1px rgba(255,255,255,.16);margin-bottom:30px}
  .k::before{content:'';width:8px;height:8px;border-radius:2px;background:${text};box-shadow:0 0 12px ${live}}
  h1{font-weight:760;font-size:${k.title[1].length > 14 ? 66 : 84}px;line-height:.98;letter-spacing:-.05em;margin:0 0 26px;white-space:nowrap}
  h1 span:nth-child(2){background:linear-gradient(100deg,${text} 0%,#c9d6ff 45%,${text3} 75%,${text} 100%);-webkit-background-clip:text;color:transparent}
  p{font-size:25px;line-height:1.35;margin:0 0 34px;max-width:21em;color:${text2};letter-spacing:-.01em}
  .by{display:flex;align-items:center;gap:14px;font-weight:780;font-size:22px;line-height:1;letter-spacing:.26em}
  .tile{width:46px;height:46px;border-radius:14px;background:${text};display:grid;place-items:center}
  .by small{font:650 12px ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;color:${text3};background:rgba(255,255,255,.06);padding:5px 8px;border-radius:7px}
  .core{position:relative;width:540px;height:540px}
  .core > *{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)}
  .glow{width:360px;height:360px;border-radius:50%;background:radial-gradient(closest-side,rgba(122,162,255,.38),transparent 72%);filter:blur(24px)}
  .disc{width:256px;height:256px;border-radius:50%;background:radial-gradient(120% 90% at 28% 12%,rgba(255,255,255,.1),transparent 55%),rgba(32,33,40,.7);border:1px solid rgba(255,255,255,.12);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 24px 60px -12px rgba(0,0,0,.7),0 0 90px -18px rgba(122,162,255,.45),0 0 0 6px rgba(255,255,255,.04),0 0 0 7px rgba(255,255,255,.14)}
  .mark{filter:drop-shadow(0 0 22px rgba(122,162,255,.35));margin-top:-4px}
</style></head><body><div class="wrap"><div class="grid"></div>
  <svg class="wm" viewBox="${OMEGA_MARK_VIEWBOX}"><g fill="#fff" transform="${OMEGA_MARK_TRANSFORM}">${markPaths}</g></svg>
  <div class="copy"><div class="k">${k.kicker}</div><h1><span style="display:block">${k.title[0]}</span><span style="display:block">${k.title[1]}</span></h1><p>${k.line}</p>
  <div class="by"><span class="tile"><svg width="28" viewBox="${OMEGA_MARK_VIEWBOX}"><g fill="${bg}" transform="${OMEGA_MARK_TRANSFORM}">${markPaths}</g></svg></span>OMEGA <small>by HoodLock</small></div></div>
  <div class="art">${k.art}</div></div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
// OG_ONLY=token,proof renders just those cards.
const only = process.env.OG_ONLY ? process.env.OG_ONLY.split(',') : null;
for (const [name, k] of Object.entries(CARDS).filter(([n]) => !only || only.includes(n))) {
  await page.route(BASE + '/__og', (r) => r.fulfill({ contentType: 'text/html', body: html(k) }));
  await page.goto(BASE + '/__og', { waitUntil: 'networkidle' });
  await page.screenshot({ path: resolve(out, `${name}.png`) });
  await page.unroute(BASE + '/__og');
  console.log('og', name);
}
await browser.close();
