#!/usr/bin/env node
// Playwright screenshots of the built portal. Start `pnpm --filter @omega/docs preview` first.
// Playwright is not a dependency of this package: the repo keeps one cached copy for design tooling.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../design/prototypes/tools/package.json'));
const { chromium } = require('playwright');
const BASE = process.env.SITE ?? 'http://localhost:3600';
const OUT = resolve(here, '../shots');
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const report = { errors: [], csp: [], checks: {} };
async function page(viewport, opts = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: opts.dpr ?? 1, reducedMotion: opts.reducedMotion ?? 'no-preference', colorScheme: 'light' });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => report.errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); if (/Content Security Policy/i.test(m.text())) report.csp.push(m.text()); });
  return p;
}
const settle = async (p) => { await p.waitForLoadState('networkidle'); await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(150); };
const shot = async (p, name, full = false) => { await p.screenshot({ path: resolve(OUT, name), fullPage: full }); console.log('shot', name); };

const desk = { width: 1440, height: 900 };

// 1. home
let p = await page(desk);
await p.goto(BASE + '/'); await settle(p);
await shot(p, 'home.png');
await shot(p, 'home-full.png', true);

// 2. user page
await p.goto(BASE + '/user/vaults-vs-wallet-balances'); await settle(p);
await shot(p, 'user-page.png');
// expand the details block
await p.locator('details.doc-details summary').first().click();
await p.locator('details.doc-details').first().scrollIntoViewIfNeeded();
await shot(p, 'user-page-details.png');

// 3. developer page with tables
await p.goto(BASE + '/developers/contracts'); await settle(p);
await shot(p, 'developer-tables.png');
await p.locator('#economics-fees-401050-buyback-rewards, h2').nth(2).scrollIntoViewIfNeeded().catch(() => {});
await p.evaluate(() => document.querySelectorAll('.doc-table')[2]?.scrollIntoView({ block: 'start' }));
await p.evaluate(() => window.scrollBy(0, -100));
await shot(p, 'developer-tables-2.png');

// 3b. API reference
await p.goto(BASE + '/reference/api'); await settle(p);
await p.evaluate(() => document.getElementById('endpoints')?.scrollIntoView());
await p.evaluate(() => window.scrollBy(0, -90));
await shot(p, 'api-reference.png');

// 3c. architecture with mermaid source
await p.goto(BASE + '/reference/architecture'); await settle(p);
await p.evaluate(() => document.querySelector('.doc-diagram')?.scrollIntoView());
await p.evaluate(() => window.scrollBy(0, -120));
await shot(p, 'architecture-diagram-source.png');

// 4. legal page
await p.goto(BASE + '/legal/privacy-policy'); await settle(p);
await shot(p, 'legal-draft.png');

// 5. search open via keyboard: '/' focuses, type, ArrowDown selects
await p.goto(BASE + '/user/getting-started'); await settle(p);
await p.keyboard.press('/');
await p.keyboard.type('recovery key', { delay: 20 });
await p.waitForSelector('.search__opt');
await p.keyboard.press('ArrowDown');
await p.waitForTimeout(100);
report.checks.searchFocused = await p.evaluate(() => document.activeElement?.classList.contains('search__input'));
report.checks.searchResults = await p.locator('.search__opt').count();
report.checks.activeOption = await p.locator('.search__opt[aria-selected="true"] .search__where').innerText();
await shot(p, 'search-open.png');
await p.keyboard.press('Enter');
await p.waitForTimeout(300);
report.checks.searchEnterUrl = p.url().replace(BASE, '');
report.checks.searchEnterFocus = await p.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);

// 6. graphite theme
await p.goto(BASE + '/developers/hoodlock-integration'); await settle(p);
await p.getByRole('button', { name: 'Graphite' }).first().click();
await p.waitForTimeout(150);
await shot(p, 'graphite-developer.png');
await p.getByRole('button', { name: 'Paper' }).first().click();

// keyboard: skip link
await p.goto(BASE + '/user/recovery'); await settle(p);
await p.keyboard.press('Tab');
report.checks.firstTab = await p.evaluate(() => document.activeElement?.textContent);
await p.keyboard.press('Enter');
report.checks.afterSkip = await p.evaluate(() => document.activeElement?.id);

// landmarks
report.checks.landmarks = await p.evaluate(() => ({
  banner: document.querySelectorAll('header.top').length,
  main: document.querySelectorAll('main').length,
  navs: [...document.querySelectorAll('nav')].map((n) => n.getAttribute('aria-label')),
  h1: document.querySelectorAll('h1').length,
}));
await p.context().close();

// 7. mobile 390x844
p = await page({ width: 390, height: 844 }, { dpr: 2 });
await p.goto(BASE + '/'); await settle(p);
await shot(p, 'mobile-home.png');
await p.goto(BASE + '/developers/contracts'); await settle(p);
await shot(p, 'mobile-developer.png');
report.checks.mobileOverflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
await p.getByRole('button', { name: 'Contents' }).click();
await p.waitForTimeout(150);
await shot(p, 'mobile-nav-open.png');
await p.keyboard.press('Escape');
await p.goto(BASE + '/legal/terms-of-use'); await settle(p);
await shot(p, 'mobile-legal.png');
await p.locator('.search__input').click();
await p.keyboard.type('hoodlock', { delay: 20 });
await p.waitForSelector('.search__opt');
await shot(p, 'mobile-search.png');
await p.context().close();

// 8. reduced motion: no transitions
p = await page(desk, { reducedMotion: 'reduce' });
await p.goto(BASE + '/user/key-custody'); await settle(p);
report.checks.reducedMotionTransition = await p.evaluate(() => getComputedStyle(document.querySelector('.doc-details__mark'), '::after').transitionDuration);
await p.context().close();

await browser.close();
writeFileSync(resolve(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
