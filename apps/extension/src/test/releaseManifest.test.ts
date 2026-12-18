/** Red team L5: packaging refuses dev manifests (dev version_name, localhost / 127.0.0.1 host access). */
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs build script without types
import { assertReleaseManifest, releaseManifestProblems } from '../../scripts/manifest-check.mjs';

const release = {
  manifest_version: 3,
  version: '0.1.0',
  version_name: '0.1.0',
  optional_permissions: ['scripting'],
  optional_host_permissions: ['https://*/*'],
  externally_connectable: { matches: ['https://app.omegavault.tech/*'], ids: [] },
};

describe('release manifest gate', () => {
  it('accepts the release manifest', () => {
    expect(releaseManifestProblems(release)).toEqual([]);
    expect(() => assertReleaseManifest(release)).not.toThrow();
  });

  it('refuses a dev version_name', () => {
    expect(releaseManifestProblems({ ...release, version_name: '0.1.0 dev' })).toHaveLength(1);
    expect(releaseManifestProblems({ ...release, version_name: '0.1.0-DEV' })).toHaveLength(1);
    expect(() => assertReleaseManifest({ ...release, version_name: '0.1.0 dev' })).toThrow(/dev build/);
  });

  it('refuses localhost / 127.0.0.1 in host, optional host and externally_connectable permissions', () => {
    for (const m of [
      { ...release, host_permissions: ['http://127.0.0.1/*'] },
      { ...release, optional_host_permissions: ['https://*/*', 'http://localhost/*'] },
      { ...release, optional_host_permissions: ['http://[::1]:8545/*'] },
      { ...release, externally_connectable: { matches: ['http://localhost:5173/*'] } },
    ]) expect(releaseManifestProblems(m).length, JSON.stringify(m)).toBeGreaterThan(0);
    // A public host that merely contains the word is fine.
    expect(releaseManifestProblems({ ...release, optional_host_permissions: ['https://localhostess.example/*'] })).toEqual([]);
  });
});
