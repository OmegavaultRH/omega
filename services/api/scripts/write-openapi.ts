/** Writes services/api/openapi.json from the same source the server serves. */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApiDocument } from '../src/openapi.ts';
import { DEFAULT_API_CONFIG } from '../src/server.ts';

const file = join(dirname(fileURLToPath(import.meta.url)), '../openapi.json');
writeFileSync(file, JSON.stringify(openApiDocument(DEFAULT_API_CONFIG), null, 2) + '\n');
console.log(`wrote ${file}`);
