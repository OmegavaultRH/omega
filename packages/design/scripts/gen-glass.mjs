// Writes src/glass/tokens.css from src/glass/tokens.ts (the single source). Node >= 23 strips TS types natively.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { glassTokensCss } from '../src/glass/tokens.ts';
const out = fileURLToPath(new URL('../src/glass/tokens.css', import.meta.url));
writeFileSync(out, glassTokensCss());
console.log('wrote', out);
