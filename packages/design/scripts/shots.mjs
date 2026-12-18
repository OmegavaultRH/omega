// Screenshots + checks of the built gallery (run `pnpm --filter @omega/design gallery:build` first).
// Writes PNGs and audit.json to design/system-shots/. Uses Playwright from this package or from
// design/prototypes/tools (already installed there) and the cached Chromium.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const out = `${repo}design/system-shots/`;
mkdirSync(out, { recursive: true });

function loadPlaywright() {
  for (const base of [`${here}../`, `${repo}design/prototypes/tools/`]) {
    try {
      return createRequire(base + 'package.json')('playwright');
    } catch {}
  }
  throw new Error('playwright not found (install it in design/prototypes/tools or as a devDependency)');
}
const { chromium } = loadPlaywright();

const server = await preview({ configFile: `${here}../gallery/vite.config.ts`, preview: { port: 5198, strictPort: false } });
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch();
const audit = { base, errors: [], csp: [], sections: {}, keyboard: {}, raf: {}, files: [] };

async function page(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1680, height: opts.height ?? 1000 }, deviceScaleFactor: opts.dpr ?? 2, reducedMotion: opts.reduced ? 'reduce' : 'no-preference' });
  const p = await ctx.newPage();
  await p.addInitScript(() => {
    window.__raf = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      window.__raf++;
      return raf(cb);
    };
  });
  p.on('pageerror', (e) => audit.errors.push(String(e)));
  p.on('console', (m) => {
    if (m.type() === 'error') (m.text().includes('Content Security Policy') ? audit.csp : audit.errors).push(m.text());
  });
  return p;
}
const shot = async (target, name) => {
  await target.screenshot({ path: out + name, animations: 'disabled' });
  audit.files.push(name);
};

const SECTIONS = ['tokens', 'brand', 'core-states', 'core', 'extension', 'review', 'proof', 'lattice', 'forms', 'feedback', 'data', 'narrow'];
{
  const p = await page();
  for (const s of SECTIONS) {
    await p.goto(`${base}?only=${s}`);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(150);
    await shot(p.locator(`#${s}`), `section-${s}.png`);
  }
  await p.close();
}

// Narrow frames (320 / 390 px) and the 138 px popup disc: per theme, plus overflow and lens-size checks.
audit.narrow = {};
for (const theme of ['paper', 'graphite']) {
  const p = await page({ width: 1500 });
  await p.goto(`${base}?only=narrow&theme=${theme}`);
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(150);
  const figs = p.locator('#narrow figure[data-shot]');
  for (let i = 0; i < (await figs.count()); i++) await shot(figs.nth(i), `narrow-${theme}-${await figs.nth(i).getAttribute('data-shot')}.png`);
  audit.narrow[theme] = await p.evaluate(() => {
    const out = { overflow: [], lens: {} };
    for (const f of document.querySelectorAll('.g-frame320, .g-frame390')) {
      const fr = f.getBoundingClientRect();
      for (const el of f.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > fr.right + 0.5 || r.left < fr.left - 0.5)) out.overflow.push(`${f.className}: ${el.className || el.tagName} (${Math.round(r.right - fr.right)} px)`);
      }
    }
    // Brief lens, every state: printed px of each line, whether it stays inside the lens, and the stamp row.
    for (const brief of document.querySelectorAll('.g-frame262.is-brief')) {
      const svg = brief.querySelector('.om-core__svg');
      const scale = svg.getBoundingClientRect().width / 520;
      const lens = brief.querySelector('.om-core__lens').getBoundingClientRect();
      const texts = [...brief.querySelectorAll('.om-core__lenstext text')];
      out.lens[brief.dataset.shot.replace('lens-brief-', '')] = {
        discPx: Math.round(svg.getBoundingClientRect().width),
        lines: texts.map((t) => `${t.textContent} ${(parseFloat(t.style.fontSize) * scale).toFixed(1)}px`),
        minPx: Math.min(...texts.map((t) => parseFloat(t.style.fontSize) * scale)),
        insideLens: texts.every((t) => { const r = t.getBoundingClientRect(); return r.left >= lens.left - 0.5 && r.right <= lens.right + 0.5; }),
        stampRow: brief.querySelector('.om-core__stamps')?.textContent ?? null,
      };
    }
    return out;
  });
  await p.close();
}
// Real viewport at 390 and 320 px: sections that print hashes, receipts, findings, reviews and dialogs must not
// scroll horizontally (document scrollWidth equals the viewport).
for (const w of [390, 320]) {
  const p = await page({ width: w, height: 900 });
  audit.narrow[`viewport${w}`] = {};
  // The narrow section holds a deliberate 390 px frame, so it is checked only at 390.
  for (const sec of ['proof', 'review', 'feedback', 'data', 'forms', ...(w === 390 ? ['narrow'] : [])]) {
    await p.goto(`${base}?only=${sec}&theme=paper`);
    await p.evaluate(() => document.fonts.ready);
    const sw = await p.evaluate(() => document.documentElement.scrollWidth);
    audit.narrow[`viewport${w}`][sec] = sw;
    if (w === 390 && (sec === 'proof' || sec === 'review')) {
      await p.screenshot({ path: out + `${sec}-paper-390.png`, fullPage: true, animations: 'disabled' });
      audit.files.push(`${sec}-paper-390.png`);
    }
  }
  await p.close();
}

// Core: every state, each theme, at 380 px
for (const theme of ['paper', 'graphite']) {
  const p = await page({ width: 1300 });
  await p.goto(`${base}?only=core-states&theme=${theme}`);
  await p.evaluate(() => document.fonts.ready);
  const frames = p.locator('.g-frame380');
  for (let i = 0; i < (await frames.count()); i++) {
    const state = (await frames.nth(i).locator('figcaption').textContent()).trim();
    await shot(frames.nth(i), `core-${theme}-${state}.png`);
  }
  // Extension home compositions
  await p.goto(`${base}?only=extension&theme=${theme}`);
  await p.evaluate(() => document.fonts.ready);
  const pops = p.locator('.g-popup');
  const names = ['risk', 'pending', 'final', 'demo'];
  for (let i = 0; i < (await pops.count()); i++) await shot(pops.nth(i), `extension-${theme}-${names[i]}.png`);
  await p.close();
}

// Reduced motion: pending popup (hatch must be static) + rAF count while idle
{
  const p = await page({ width: 1300, reduced: true });
  await p.goto(`${base}?only=extension&theme=graphite`);
  await p.evaluate(() => document.fonts.ready);
  await shot(p.locator('.g-popup').nth(1), 'extension-graphite-pending-reduced.png');
  const anim = await p.evaluate(() => getComputedStyle(document.querySelector('.om-core__hatch')).animationName);
  audit.raf.reducedHatchAnimation = anim;
  await p.close();
}
{
  const p = await page({ width: 1300 });
  await p.goto(`${base}?only=extension&theme=graphite`);
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(400);
  const before = await p.evaluate(() => window.__raf);
  await p.waitForTimeout(2000);
  const after = await p.evaluate(() => window.__raf);
  audit.raf.idleTwoSecondsWithPendingHatch = after - before;
  audit.raf.hatchAnimation = await p.evaluate(() => {
    const cs = getComputedStyle(document.querySelector('.om-core__hatch'));
    return `${cs.animationName} ${cs.animationDuration} ${cs.animationTimingFunction}`;
  });
  await p.close();
}

// Keyboard: orbit and lens
{
  const p = await page({ width: 1300 });
  await p.goto(`${base}?only=core&theme=paper`);
  await p.evaluate(() => document.fonts.ready);
  const k = audit.keyboard;
  await p.locator('.om-core__textbtn').focus();
  await p.keyboard.press('Tab'); // lens
  k.tab1 = await p.evaluate(() => document.activeElement?.className);
  await p.keyboard.press('Tab'); // orbit (roving)
  k.tab2 = await p.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  await p.keyboard.press('ArrowRight');
  k.arrowRight = await p.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  k.bezel = await p.evaluate(() => getComputedStyle(document.querySelector('.om-core__indexer')).getPropertyValue('--om-rot'));
  await p.keyboard.press('End');
  k.end = await p.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  await p.keyboard.press('Enter');
  k.enterOpened = (await p.locator('.g-core-wide .om-micro').last().textContent()).trim();
  // The gallery starts with the proof unfolded: first Esc closes the proof and returns focus to the lens.
  await p.keyboard.press('Escape');
  k.esc1 = await p.evaluate(() => ({ focus: document.activeElement?.className, proofExpanded: document.querySelector('.om-core__lensbtn')?.getAttribute('aria-expanded') }));
  await p.keyboard.press('Enter');
  k.lensEnterReopensProof = await p.evaluate(() => document.activeElement?.getAttribute('aria-expanded'));
  await p.keyboard.press('Escape');
  await p.keyboard.press('Tab');
  await p.keyboard.press('Escape');
  k.esc2ClearsOrbitFocus = await p.evaluate(() => !document.querySelector('.om-orb.is-focus'));
  await shot(p.locator('#core'), 'core-keyboard-after-escape.png');
  await p.locator('.om-core__textbtn').click();
  k.textViewRows = await p.locator('.om-core__text .om-row').count();
  k.textViewDestinations = await p.locator('.om-core__textdest').count();
  await shot(p.locator('#core'), 'core-text-view.png');
  await p.close();
}

// Dialog / palette / review keyboard
{
  const p = await page({ width: 1300 });
  await p.goto(`${base}?only=feedback&theme=graphite`);
  await p.evaluate(() => document.fonts.ready);
  await p.getByRole('button', { name: 'Open dialog' }).click();
  audit.keyboard.dialogOpenFocus = await p.evaluate(() => document.activeElement?.textContent);
  await shot(p, 'dialog-modal-graphite.png');
  await p.keyboard.press('Escape');
  audit.keyboard.dialogEscReturnsFocus = await p.evaluate(() => document.activeElement?.textContent);
  await p.keyboard.press('Control+k');
  await p.waitForTimeout(100);
  await p.keyboard.type('sec');
  await p.waitForTimeout(100);
  audit.keyboard.paletteFiltered = await p.locator('dialog.om-cmd:not(.is-inline) .om-cmd__label').allTextContents();
  audit.keyboard.paletteFocus = await p.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  await shot(p, 'command-palette-graphite.png');
  await p.keyboard.press('Escape');
  await p.getByRole('button', { name: 'Open sheet' }).click();
  await p.waitForTimeout(350);
  await shot(p, 'sheet-receive-graphite.png');
  await p.close();
}
{
  const p = await page({ width: 1300 });
  await p.goto(`${base}?only=review&theme=paper`);
  const btns = p.locator('.om-review .om-review__buttons button:last-child');
  audit.keyboard.reviewAuthorizeDisabled = [];
  for (let i = 0; i < (await btns.count()); i++) audit.keyboard.reviewAuthorizeDisabled.push({ label: (await btns.nth(i).textContent()).trim(), disabled: await btns.nth(i).isDisabled() });
  await p.close();
}

// QR element for decoding
{
  const p = await page({ width: 1300, dpr: 3 });
  await p.goto(`${base}?only=data&theme=graphite`);
  await shot(p.locator('.om-qr svg').first(), 'qr-check.png');
  await p.close();
}

// Full page, both themes side by side
{
  const p = await page({ dpr: 1 });
  await p.goto(base);
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: out + 'gallery-full.png', fullPage: true, animations: 'disabled' });
  audit.files.push('gallery-full.png');
  await p.close();
}

writeFileSync(out + 'audit.json', JSON.stringify(audit, null, 2));
console.log(JSON.stringify({ errors: audit.errors, csp: audit.csp, keyboard: audit.keyboard, raf: audit.raf, narrow: audit.narrow, files: audit.files.length }, null, 2));
await browser.close();
server.httpServer.close();
