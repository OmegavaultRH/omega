// Writes src/styles/tokens.generated.css from the TS tokens. Node >= 23 strips TS types natively.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokensCss } from '../src/tokens/css.ts';
const out = fileURLToPath(new URL('../src/styles/tokens.generated.css', import.meta.url));
writeFileSync(out, tokensCss());
console.log('wrote', out);
