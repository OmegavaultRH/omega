import { writeFileSync } from 'node:fs';
import { buildRevenueVectors } from '../src/revenue-vectors.ts';
const out = new URL('../test-vectors/revenue-split.json', import.meta.url);
writeFileSync(out, JSON.stringify(buildRevenueVectors(), null, 2) + '\n');
console.log('wrote', out.pathname);
