import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RELAYER_ERROR_TEXT } from './services';

// RT3-REL-02 (relayer): after an on-chain revert the relayer refuses the same nullifier for a while with
// 409 `recently_reverted`. The app must explain that the money was not spent instead of a generic error.
describe('RT3-REL-02 relay error text', () => {
  it('the relayer emits recently_reverted and the app has a specific message for it', () => {
    const src = readFileSync(new URL('../../../../services/relayer/src/relayer.ts', import.meta.url), 'utf8');
    expect(src).toContain("'recently_reverted'");
    expect(RELAYER_ERROR_TEXT.recently_reverted).toMatch(/not spent/);
  });
});
