/**
 * Privacy products flip from Coming soon to Live only through the generated add-on flags (addons.4663.ts, written by
 * packages/chain/scripts/gen-deployments.mjs from contracts/deployments/4663/privacy.json). Both states must pass the
 * registry's own checks (no Live with the deployment blocker, no disallowed wording).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const PRIVACY_IDS = ['privacy-pools', 'quantum-privacy-pools', 'shielded-swaps', 'private-sends', 'private-bridge-out', 'private-swap', 'private-bridge', 'relayer'] as const;
const BANNED = /prototype|audit|quantum-proof|anonymous|untraceable|invisible|quantum-encrypted|MEV protection|coming soon/i;

async function load(privacy: boolean) {
  vi.resetModules();
  vi.doMock('./addons.4663.ts', () => ({ ADDONS_4663: { privacy } }));
  return import('./maturity.ts');
}

afterEach(() => {
  vi.doUnmock('./addons.4663.ts');
  vi.resetModules();
});

describe('privacy products follow the deployments file', () => {
  it('without the add-on: Coming soon, with the deployment blocker', async () => {
    const m = await load(false);
    expect(m.PRIVACY_ADDON_LIVE).toBe(false);
    expect(m.validateRegistry()).toEqual([]);
    for (const id of PRIVACY_IDS) {
      const f = m.getFeature(id);
      expect(f.availability, id).toBe('Coming soon');
      if (id !== 'relayer') expect(f.blockers, id).toContain('B-004');
    }
  });
  it('with the add-on: Live, deployment blocker gone, live wording only', async () => {
    const m = await load(true);
    expect(m.PRIVACY_ADDON_LIVE).toBe(true);
    expect(m.validateRegistry()).toEqual([]);
    for (const id of PRIVACY_IDS) {
      const f = m.getFeature(id);
      expect(f.availability, id).toBe('Live');
      expect(f.blockers, id).not.toContain('B-004');
      expect(f.availabilityText, id).not.toMatch(BANNED);
      expect(f.availabilityText, id).not.toMatch(/opens with privacy pools|after deployment|local chain|local fork/i);
    }
    // Everything else is unchanged by the flag.
    expect(m.getFeature('stealth-addresses').availability).toBe('Live');
    expect(m.getFeature('cross-chain-infra').availability).toBe('Launching soon');
  });
  it('the committed flag matches the committed deployments file (no privacy.json yet)', async () => {
    const { ADDONS_4663 } = await import('./addons.4663.ts');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const url = await import('node:url');
    const dir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../../../contracts/deployments/4663');
    expect(ADDONS_4663.privacy).toBe(fs.existsSync(path.join(dir, 'privacy.json')));
  });
});
