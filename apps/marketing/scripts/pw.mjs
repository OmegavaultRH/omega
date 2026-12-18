// Playwright is not a dependency of this package: the repo keeps one cached copy for design tooling.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../design/prototypes/tools/package.json'));
export const { chromium } = require('playwright');
export const BASE = process.env.SITE ?? 'http://localhost:3100';
export const OUT = resolve(here, '../shots');
