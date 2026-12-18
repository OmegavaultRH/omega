import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage();
const errs = [];
p.on('pageerror', (e) => errs.push(e.message));
p.on('console', (m) => { if (m.type() === 'error') errs.push('console:' + m.text().slice(0, 200)); });
for (const u of process.argv.slice(2)) {
  errs.length = 0;
  await p.goto(u, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1000);
  const len = await p.evaluate(() => document.getElementById('root')?.innerText.length ?? 0);
  console.log(u, 'rootTextLen', len, 'hash', await p.evaluate(() => location.hash), 'errors', JSON.stringify(errs));
}
await b.close();
