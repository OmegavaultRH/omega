// Full-page desktop screenshot of a docs page (used for the Phantom onboarding article, whose popup images sit below the fold).
import { chromium } from 'playwright';
const [url, out] = process.argv.slice(2);
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.goto(url, { waitUntil: 'load', timeout: 30000 });
for (let y = 0; y < 12000; y += 600) { await p.mouse.wheel(0, 600); await p.waitForTimeout(150); }
await p.waitForTimeout(2000);
await p.screenshot({ path: out, fullPage: true, timeout: 30000 });
console.log('ok', out); await b.close();
