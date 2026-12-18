// Screenshots of every chapter, room, lab step and route at 1440x900 and 390x844, plus reduced motion and
// two short videos. Run against `pnpm preview` (default http://localhost:3100).  node scripts/shots.mjs [filter]
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, BASE, OUT } from './pw.mjs';

mkdirSync(OUT, { recursive: true });
const only = process.argv[2] ?? '';
const VIEWS = { d: { width: 1440, height: 900 }, m: { width: 390, height: 844 } };
const errors = [];
const browser = await chromium.launch();

async function page(view, opts = {}) {
  const ctx = await browser.newContext({ viewport: VIEWS[view], reducedMotion: opts.reduce ? 'reduce' : 'no-preference', ...(opts.ctx ?? {}) });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(`${view} ${p.url()} ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/127.0.0.1:3500|localhost:3500|ERR_CONNECTION_REFUSED|Failed to load resource/.test(m.text())) errors.push(`${view} ${p.url()} ${m.text()}`); });
  return { ctx, p };
}
const shot = (p, name) => p.screenshot({ path: resolve(OUT, `${name}.png`) });
const settle = (p, ms = 700) => p.waitForTimeout(ms);
async function scrollToSel(p, sel, off = 0) {
  await p.evaluate(([s, o]) => { const el = document.querySelector(s); if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY + o); }, [sel, off]);
  await settle(p);
}
const clickText = async (scope, text) => { await scope.getByRole('button', { name: text }).first().click(); await settle(scope.page ? scope.page() : scope, 350); };

const JOBS = {
  async home(v) {
    const { ctx, p } = await page(v);
    await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await settle(p, 1500);
    if (v === 'd') { await p.mouse.move(1060, 450); await settle(p, 200); await p.mouse.move(1090, 470); await settle(p, 600); }
    await shot(p, `${v}-01-arrival`);
    if (v === 'd') { await p.evaluate(() => window.scrollTo(0, innerHeight * 0.6)); await settle(p, 900); await shot(p, `${v}-01-arrival-printed`); }
    const chapters = [['#mechanics', 'mechanics', [0]], ['#lab-door', 'labdoor', [0]], ['#showroom', 'showroom', v === 'd' ? [0, 900, 3400] : [0, 1400]], ['#proof-door', 'proofdoor', [0]], ['#trust-door', 'trustdoor', [0]], ['.site-footer', 'footer', [0]]];
    let i = 2;
    for (const [sel, name, offs] of chapters) {
      for (const [k, o] of offs.entries()) { await scrollToSel(p, sel, o); await shot(p, `${v}-0${i}-${name}${k ? '-' + k : ''}`); }
      i++;
    }
    await ctx.close();
  },
  async rooms(v) {
    const { ctx, p } = await page(v);
    await p.goto(BASE + '/#mechanics', { waitUntil: 'networkidle' }); await settle(p, 900);
    const plan = p.locator('.plan-room button');
    await plan.nth(0).hover(); await scrollToSel(p, '#mechanics', v === 'd' ? 380 : 500);
    await shot(p, `${v}-10-plan`);
    await plan.nth(0).click(); await p.waitForSelector('.room-open'); await settle(p, 900);
    await scrollToSel(p, ".room-open", -90); await shot(p, `${v}-11-room-authorization`);
    await clickText(p, /Submit to vault/); await shot(p, `${v}-11-room-authorization-classical`);
    await p.locator('.signer').nth(0).click(); await settle(p, 200); await clickText(p, /Submit to vault/); await shot(p, `${v}-11-room-authorization-device`);
    await p.getByRole('button', { name: 'Next room' }).click(); await p.waitForSelector('.room-asset'); await settle(p, 600);
    await scrollToSel(p, ".room-open", -90); await shot(p, `${v}-12-room-asset`);
    for (let k = 0; k < 2; k++) await p.locator('.room-actions button').first().click(); await settle(p, 300); await shot(p, `${v}-12-room-asset-transit`);
    for (let k = 0; k < 3; k++) await p.locator('.room-actions button').first().click().catch(() => {}); await settle(p, 400); await shot(p, `${v}-12-room-asset-final`);
    await p.getByRole('button', { name: 'Next room' }).click(); await p.waitForSelector('.room-notes'); await settle(p, 600);
    await scrollToSel(p, ".room-open", -90);
    await clickText(p, /Seal into pool/); await clickText(p, /Spend note/); await clickText(p, /Try to spend again/); await shot(p, `${v}-13-room-notes`);
    await p.getByRole('button', { name: 'Next room' }).click(); await p.waitForSelector('.room-fees'); await settle(p, 600);
    await scrollToSel(p, ".room-open", -90); await clickText(p, /Route this fee/); await settle(p, 900); await shot(p, `${v}-14-room-fees`);
    await p.getByRole('button', { name: 'Next room' }).click(); await p.waitForSelector('.room-proof'); await settle(p, 600);
    await scrollToSel(p, ".room-open", -90); await shot(p, `${v}-15-room-proof`);
    await ctx.close();
  },
  async lab(v) {
    const { ctx, p } = await page(v);
    await p.goto(BASE + '/lab', { waitUntil: 'networkidle' }); await settle(p, 900);
    await shot(p, `${v}-20-lab`);
    const ex = (id) => p.locator(`#${id}`);
    await scrollToSel(p, '#deposit', -60); await shot(p, `${v}-21-lab-deposit-1`);
    await ex('deposit').getByRole('button', { name: /Review deposit/ }).click(); await settle(p, 500); await scrollToSel(p, '#deposit', -60); await shot(p, `${v}-21-lab-deposit-2-review`);
    await ex('deposit').getByRole('button', { name: /^Authorize/ }).click().catch(() => {}); await settle(p, 1200); await scrollToSel(p, '#deposit', -60); await shot(p, `${v}-21-lab-deposit-3-pending`);
    await p.waitForTimeout(5000); await shot(p, `${v}-21-lab-deposit-4-final`);
    await scrollToSel(p, '#approval', -60); await shot(p, `${v}-22-lab-approval-1`);
    await ex('approval').getByRole('button', { name: /Review the request/ }).click(); await settle(p, 500); await scrollToSel(p, '#approval', -60); await shot(p, `${v}-22-lab-approval-2-review`);
    await ex('approval').getByRole('button', { name: /^Reject/ }).click().catch(() => {}); await settle(p, 500); await shot(p, `${v}-22-lab-approval-3-outcome`);
    await scrollToSel(p, '#shielded', -60);
    await ex('shielded').getByRole('radio', { name: /Unique amount/ }).click();
    for (let k = 0; k < 6; k++) { await ex('shielded').locator('.room-actions .om-btn').click(); await p.waitForTimeout(120); }
    await settle(p, 400); await shot(p, `${v}-23-lab-shielded`);
    await scrollToSel(p, '#recovery', -60); await shot(p, `${v}-24-lab-recovery-1`);
    await ex('recovery').getByRole('radio').nth(1).click().catch(() => {});
    await ex('recovery').getByRole('button', { name: /attacker starts/ }).click().catch(() => {});
    for (let k = 0; k < 2; k++) await ex('recovery').getByRole('button', { name: /Wait one day/ }).click().catch(() => {});
    await settle(p, 300); await shot(p, `${v}-24-lab-recovery-2-stolen`);
    await ex('recovery').getByRole('button', { name: /Cancel from your phone/ }).click().catch(() => {}); await settle(p, 300); await shot(p, `${v}-24-lab-recovery-3-cancelled`);
    await scrollToSel(p, '#compare', -60); await shot(p, `${v}-25-lab-compare-1`);
    await ex('compare').locator('.cmp-cell').first().click(); await settle(p, 400); await shot(p, `${v}-25-lab-compare-2-result`);
    await ctx.close();
  },
  async routes(v) {
    const { ctx, p } = await page(v);
    const go = async (path, name, sel, off = 0) => { await p.goto(BASE + path, { waitUntil: 'networkidle' }); await settle(p, 900); if (sel) await scrollToSel(p, sel, off); await shot(p, `${v}-${name}`); };
    await go('/proof', '30-proof-live');
    await p.getByRole('radio', { name: 'Demo dataset' }).click(); await settle(p, 600); await scrollToSel(p, '.demo-frame', -70); await shot(p, `${v}-31-proof-demo`);
    await p.locator('.m-lane button').nth(0).click(); await settle(p, 500); await scrollToSel(p, '.m-detail', -90); await shot(p, `${v}-32-proof-demo-burn`);
    await p.locator('.m-lane button').nth(1).click(); await settle(p, 500); await scrollToSel(p, '.m-detail', -90); await shot(p, `${v}-33-proof-demo-epochs`);
    await p.locator('.m-trunk').click(); await settle(p, 500); await scrollToSel(p, '.m-detail', -90); await shot(p, `${v}-34-proof-demo-receipts`);
    await go('/trust', '40-trust');
    await go('/trust', '41-trust-contracts', '#contracts', -80);
    await go('/trust', '42-trust-token', '#fees', -80);
    await go('/products/quantum-privacy-pools', '50-product-qpp');
    await go('/products/quantum-privacy-pools', '51-product-qpp-body', '.product-avail', -80);
    await go('/products/vaults', '52-product-vaults');
    await go('/legal/risk', '60-legal-risk');
    await go('/status', '61-status');
    await go('/status', '62-status-registry', '.status-reg', -80);
    await go('/does-not-exist', '63-notfound');
    await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await p.getByRole('button', { name: 'Index' }).click(); await settle(p, 500); await shot(p, `${v}-64-index`);
    await ctx.close();
  },
  async reduced(v) {
    const { ctx, p } = await page(v, { reduce: true });
    await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await settle(p, 900);
    await shot(p, `${v}-70-reduced-arrival`);
    await scrollToSel(p, '#mechanics', 0); await shot(p, `${v}-71-reduced-mechanics`);
    await scrollToSel(p, '#showroom', 0); await shot(p, `${v}-72-reduced-showroom`);
    await ctx.close();
    // in-page switch (OS allows motion): Skip motion on the hero
    const b = await page(v);
    await b.p.goto(BASE + '/', { waitUntil: 'networkidle' }); await settle(b.p, 400);
    await b.p.getByRole('button', { name: /Skip motion/ }).click(); await settle(b.p, 500);
    await shot(b.p, `${v}-73-skip-motion-arrival`);
    await b.ctx.close();
  },
  async video() {
    const dir = resolve(OUT, 'video-tmp'); rmSync(dir, { recursive: true, force: true });
    const rec = async (name, fn) => {
      const { ctx, p } = await page('d', { ctx: { recordVideo: { dir, size: { width: 1440, height: 900 } } } });
      await fn(p); const path = await p.video().path(); await ctx.close();
      renameSync(path, resolve(OUT, `${name}.webm`));
    };
    await rec('arrival', async (p) => {
      await p.goto(BASE + '/', { waitUntil: 'networkidle' }); await p.waitForTimeout(1600);
      for (let t = 0; t <= 40; t++) { const a = t / 40 * Math.PI * 2; await p.mouse.move(1040 + Math.cos(a) * 220, 420 + Math.sin(a) * 200); await p.waitForTimeout(45); }
      await p.locator('.core-legend button').nth(2).hover(); await p.waitForTimeout(700);
      for (let y = 0; y <= 700; y += 35) { await p.mouse.wheel(0, 35); await p.waitForTimeout(40); }
      await p.waitForTimeout(800);
    });
    await rec('lab', async (p) => {
      await p.goto(BASE + '/lab#shielded', { waitUntil: 'networkidle' }); await p.waitForTimeout(800);
      const ex = p.locator('#shielded');
      await ex.getByRole('radio', { name: /Unique amount/ }).click(); await p.waitForTimeout(500);
      for (let k = 0; k < 6; k++) { await ex.locator('.room-actions .om-btn').click(); await p.waitForTimeout(550); }
      await p.waitForTimeout(900);
      await p.evaluate(() => document.querySelector('#compare')?.scrollIntoView()); await p.waitForTimeout(600);
      await p.locator('#compare .cmp-cell').nth(1).click(); await p.waitForTimeout(1500);
    });
    rmSync(dir, { recursive: true, force: true });
  },
};

for (const [name, job] of Object.entries(JOBS)) {
  if (only && !name.includes(only)) continue;
  if (name === 'video') { await job(); continue; }
  for (const v of ['d', 'm']) await job(v);
}
await browser.close();
console.log(`shots: ${readdirSync(OUT).length} files in ${OUT}`);
if (errors.length) { console.log('page errors:\n' + errors.join('\n')); process.exitCode = 1; }
