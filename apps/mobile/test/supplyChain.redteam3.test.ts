/**
 * Red team round 3 (2026-12-15), RT3-SC-01: the phone app is a standalone npm project (not in the pnpm workspace), so
 * the workspace's release-age, trust and install-script rules (pnpm-workspace.yaml, SC-01/SC-02) never applied to it.
 * A fresh `npm install` there would take a version published minutes ago and run its install scripts.
 * The project .npmrc now sets the same rules for npm; the lockfile is checked for registry-only, integrity-pinned
 * entries and for the known-compromised releases of 2024-2025.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const here = resolve(__dirname, '..');
const npmrc = () => {
  const p = resolve(here, '.npmrc');
  if (!existsSync(p)) return {} as Record<string, string>;
  return Object.fromEntries(
    readFileSync(p, 'utf8')
      .split('\n')
      .map((l) => l.replace(/[#;].*$/, '').trim())
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  ) as Record<string, string>;
};
const lock = JSON.parse(readFileSync(resolve(here, 'package-lock.json'), 'utf8')) as { lockfileVersion: number; packages: Record<string, { version?: string; resolved?: string; integrity?: string; link?: boolean; hasInstallScript?: boolean }> };

/** Releases known to have been published by attackers (npm advisories / incident reports 2024-2025). */
export const KNOWN_COMPROMISED: readonly string[] = [
  'debug@4.4.2', 'chalk@5.6.1', 'ansi-styles@6.2.2', 'strip-ansi@7.1.1', 'color-convert@3.1.1', 'supports-color@10.2.1', 'ansi-regex@6.2.1', 'wrap-ansi@9.0.1', 'slice-ansi@7.1.1', 'color-name@2.0.1', 'is-arrayish@0.3.3', 'simple-swizzle@0.2.3', 'error-ex@1.3.3', 'has-ansi@6.0.1', 'backslash@0.2.1', 'chalk-template@1.1.1', 'supports-hyperlinks@4.1.1', 'color-string@2.1.1', 'color@5.0.1',
  '@ctrl/tinycolor@4.1.1', '@ctrl/tinycolor@4.1.2', '@solana/web3.js@1.95.6', '@solana/web3.js@1.95.7',
  'eslint-config-prettier@8.10.1', 'eslint-config-prettier@9.1.1', 'eslint-config-prettier@10.1.6', 'eslint-config-prettier@10.1.7', 'eslint-plugin-prettier@4.2.2', 'eslint-plugin-prettier@4.2.3', 'synckit@0.11.9', '@pkgr/core@0.2.8', 'napi-postinstall@0.3.1', 'is@3.3.1', 'is@5.0.0',
  '@rspack/core@1.1.7', '@rspack/cli@1.1.7', 'rand-user-agent@1.0.110', 'nx@20.9.0', 'nx@20.10.0', 'nx@20.11.0', 'nx@20.12.0', 'nx@21.5.0', 'nx@21.6.0', 'nx@21.7.0', 'nx@21.8.0',
];

describe('RT3-SC-01 mobile npm project: same supply-chain rules as the pnpm workspace', () => {
  it('.npmrc: release age of at least 1 day, no install scripts, exact versions for new dependencies', () => {
    const c = npmrc();
    expect(Number(c['min-release-age'])).toBeGreaterThanOrEqual(1);
    expect(c['ignore-scripts']).toBe('true');
    expect(c['save-exact']).toBe('true');
  });

  it('lockfile v3: every package from registry.npmjs.org with a sha512 integrity', () => {
    expect(lock.lockfileVersion).toBe(3);
    const bad = Object.entries(lock.packages).filter(([k, v]) => k && !v.link && (!v.resolved?.startsWith('https://registry.npmjs.org/') || !/^sha512-/.test(v.integrity ?? '')));
    expect(bad.map(([k]) => k)).toEqual([]);
  });

  it('only the reviewed optional native helper declares an install script (and scripts are not run anyway)', () => {
    const withScripts = Object.entries(lock.packages).filter(([, v]) => v.hasInstallScript).map(([k, v]) => `${k.replace(/^.*node_modules\//, '')}@${v.version}`);
    expect(withScripts).toEqual(['fsevents@2.3.3']);
  });

  it('no known-compromised release in the lockfile', () => {
    const have = new Set(Object.entries(lock.packages).filter(([k]) => k).map(([k, v]) => `${k.replace(/^.*node_modules\//, '')}@${v.version}`));
    expect(KNOWN_COMPROMISED.filter((x) => have.has(x))).toEqual([]);
  });
});
