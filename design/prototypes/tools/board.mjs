import {chromium} from 'playwright';
import {join, dirname} from 'node:path';
const root = join(dirname(new URL(import.meta.url).pathname), '..');
const b = await chromium.launch();
for (const st of ['demo', 'risk']) {
  const p = await b.newPage({viewport: {width: 1400, height: 2700}});
  await p.goto('file://' + join(root, 'index.html'));
  if (st !== 'demo') await p.click(`[data-s="${st}"]`);
  await p.evaluate(() => document.querySelectorAll('iframe').forEach((i) => i.loading = 'eager'));
  await p.waitForTimeout(3500);
  await p.screenshot({path: join(root, 'shots', `board-${st}.png`), fullPage: true});
  console.log('board', st);
  await p.close();
}
await b.close();
