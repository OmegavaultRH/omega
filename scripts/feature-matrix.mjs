// Generates FEATURE_MATRIX.md from the single source of truth used by every app:
// packages/domain/src/maturity.ts (FEATURES). Run: node scripts/feature-matrix.mjs
import { writeFileSync } from 'node:fs';
import { AVAILABILITY_LABELS, FEATURES } from '../packages/domain/src/maturity.ts';

const order = ['approved_production','independently_reviewed','testnet_validated','local_implementation','local_simulation','design','not_started'];
const label = { approved_production:'Approved production', independently_reviewed:'Independently reviewed', testnet_validated:'Testnet validated', local_implementation:'Local implementation', local_simulation:'Local simulation', design:'Design', not_started:'Not started' };
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const rows = [...FEATURES].sort((a,b)=> (a.area??'').localeCompare(b.area??'') || order.indexOf(a.maturity)-order.indexOf(b.maturity));
const counts = Object.fromEntries(order.map(k=>[k, FEATURES.filter(f=>f.maturity===k).length]));
let md = `# Feature matrix\n\nGenerated from \`packages/domain/src/maturity.ts\` by \`node scripts/feature-matrix.mjs\` — the same registry the website,\nweb app, extension, mobile app and docs display. Users only ever see the availability label: Live (works today on\nmainnet with the user's own wallet), Launching soon (built, ships with its Omega contract deployment) or Coming soon\n(ships with a later release step). Maturity is the internal engineering level, the highest backed by evidence.\n\n`;
md += '| Shown to users as | Count |\n| --- | ---: |\n' + AVAILABILITY_LABELS.map((l)=>`| ${l} | ${FEATURES.filter((f)=>f.availability===l).length} |`).join('\n') + '\n\n';
md += '| Maturity | Count |\n| --- | ---: |\n' + order.map(k=>`| ${label[k]} | ${counts[k]} |`).join('\n') + '\n\n';
md += '| Area | Feature | Maturity | Shown to users as | What is real today | Evidence |\n| --- | --- | --- | --- | --- | --- |\n';
for (const f of rows) md += `| ${esc(f.area)} | ${esc(f.name)} | ${label[f.maturity]??f.maturity} | ${esc(f.availability)} | ${esc(f.availabilityText)} | ${esc((f.evidence??[]).map(e=>'`'+e+'`').join(', '))||'—'} |\n`;
writeFileSync(new URL('../FEATURE_MATRIX.md', import.meta.url), md);
console.log(`FEATURE_MATRIX.md: ${FEATURES.length} features`, counts);
