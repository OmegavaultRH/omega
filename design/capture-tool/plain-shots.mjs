import { chromium } from 'playwright';
const out = process.argv[2];
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1440, height: 1000 } });
for (const [name, path] of [['web-overview','/'],['web-privacy','/privacy'],['web-bridge','/bridge'],['web-security','/security'],['web-swap','/swap'],['web-vaults','/vaults']]) {
  await p.goto('http://localhost:3200' + path, { waitUntil: 'networkidle' }).catch(()=>{});
  await p.waitForTimeout(1500);
  await p.screenshot({ path: `${out}/${name}.png`, fullPage: true });
  console.log(name);
}
await b.close();
