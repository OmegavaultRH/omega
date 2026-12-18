/**
 * Generates packages/crypto/test-vectors/auth-payload.json for the contracts track.
 * TEST KEYS ONLY: seeds derive from public strings. Run from repo root:
 *   node packages/crypto/scripts/gen-auth-vectors.ts
 */
import { writeFileSync } from 'node:fs';
import { buildAuthVectors } from '../src/authVectors.ts';
const out = new URL('../test-vectors/auth-payload.json', import.meta.url);
writeFileSync(out, JSON.stringify(buildAuthVectors(), null, 2) + '\n');
console.log('wrote', out.pathname);
