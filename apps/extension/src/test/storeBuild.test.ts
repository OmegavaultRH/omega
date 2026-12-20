import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STORE_BUILD_HIDES_TOKEN_PROMOTION } from '../shared/storeBuild.ts';

const places = readFileSync(new URL('../ui/screens/Places.tsx', import.meta.url), 'utf8');

describe('store build: no token promotion', () => {
  it('the switch is on for every build', () => {
    expect(STORE_BUILD_HIDES_TOKEN_PROMOTION).toBe(true);
  });
  it('buy button, launchpad link, fee share and weekly rewards sit behind the switch', () => {
    for (const needle of ['OMEGA_TOKEN_TEXT.buy', 'ponsTokenUrl(t.address)', 'OMEGA_TOKEN_TEXT.earn', 'title="Weekly rewards"', 'title="Where the money goes"']) {
      const at = places.indexOf(needle);
      expect(at, needle).toBeGreaterThan(-1);
      const before = places.slice(0, at);
      expect(before.lastIndexOf('STORE_BUILD_HIDES_TOKEN_PROMOTION ? null'), needle).toBeGreaterThan(-1);
    }
  });
});
