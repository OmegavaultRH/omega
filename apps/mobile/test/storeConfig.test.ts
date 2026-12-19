/**
 * Store identity and link files: the values that cannot change after the first store upload, the store icon rules,
 * and the universal-link / app-link switch (app.json, the .well-known files and the link allowlist go on together).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { VERIFIED_LINK_HOSTS } from '../src/lib/deeplink';

const here = resolve(__dirname, '..');
const repo = resolve(here, '../..');
const app = JSON.parse(readFileSync(resolve(here, 'app.json'), 'utf8')).expo;
const eas = JSON.parse(readFileSync(resolve(here, 'eas.json'), 'utf8'));
const APP_ID = 'tech.omegavault.app';

/** PNG width, height and colour type from the IHDR chunk. */
function pngInfo(p: string) {
  const b = readFileSync(resolve(here, p));
  expect(b.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] };
}

describe('app identity', () => {
  it('Omega Wallet, tech.omegavault.app on both platforms', () => {
    expect(app.name).toBe('Omega Wallet');
    expect(app.ios.bundleIdentifier).toBe(APP_ID);
    expect(app.android.package).toBe(APP_ID);
    expect(JSON.stringify(app)).not.toContain('space.omega.mobile.dev');
  });

  it('version and build numbers are set', () => {
    expect(app.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Number(app.ios.buildNumber)).toBeGreaterThanOrEqual(1);
    expect(app.android.versionCode).toBeGreaterThanOrEqual(1);
  });

  it('permission texts name the app and match the plugins', () => {
    const plist = app.ios.infoPlist;
    expect(plist.NSCameraUsageDescription).toMatch(/^Omega Wallet /);
    expect(plist.NSFaceIDUsageDescription).toMatch(/^Omega Wallet /);
    const opt = (name: string) => (app.plugins as unknown[]).find((p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === name)?.[1];
    expect(opt('expo-camera')?.cameraPermission).toBe(plist.NSCameraUsageDescription);
    expect(opt('expo-local-authentication')?.faceIDPermission).toBe(plist.NSFaceIDUsageDescription);
    expect(opt('expo-secure-store')?.faceIDPermission).toBe(plist.NSFaceIDUsageDescription);
    expect(plist.ITSAppUsesNonExemptEncryption).toBe(true);
  });

  it('no OTA code updates (expo-updates) and no tracking', () => {
    const pkg = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8'));
    expect(pkg.dependencies['expo-updates']).toBeUndefined();
    expect(app.updates).toBeUndefined();
    expect(app.ios.privacyManifests.NSPrivacyTracking).toBe(false);
    expect(app.ios.privacyManifests.NSPrivacyCollectedDataTypes).toEqual([]);
  });
});

describe('store icons and splash', () => {
  it('iOS icon: 1024×1024 RGB without alpha', () => {
    expect(app.icon).toBe('./assets/icon.png');
    expect(pngInfo(app.icon)).toEqual({ w: 1024, h: 1024, colorType: 2 });
  });

  it('Android adaptive icon: foreground and monochrome layers, solid background colour', () => {
    const a = app.android.adaptiveIcon;
    for (const p of [a.foregroundImage, a.monochromeImage]) expect(pngInfo(p)).toEqual({ w: 1024, h: 1024, colorType: 6 });
    expect(a.backgroundColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('splash images exist for light and dark', () => {
    const s = (app.plugins as unknown[]).find((p): p is [string, { image: string; dark: { image: string } }] => Array.isArray(p) && p[0] === 'expo-splash-screen')?.[1];
    expect(s).toBeDefined();
    for (const p of [s!.image, s!.dark.image]) expect(existsSync(resolve(here, p))).toBe(true);
  });
});

describe('EAS profiles', () => {
  it('development, preview and production; production auto-increments for the stores', () => {
    expect(eas.build.development.developmentClient).toBe(true);
    expect(eas.build.preview.distribution).toBe('internal');
    expect(eas.build.production.autoIncrement).toBe(true);
    expect(eas.build.production.android.buildType).toBe('app-bundle');
  });

  it('holds no account ids or secrets', () => {
    const text = JSON.stringify(eas);
    for (const k of ['appleId', 'ascAppId', 'appleTeamId', 'password', 'apiKey', 'private_key']) expect(text).not.toContain(k);
  });
});

describe('universal links / app links switch (all on together, or all off)', () => {
  const sites = ['apps/web/public', 'apps/marketing/public'];
  const read = (site: string, f: string) => readFileSync(resolve(repo, site, '.well-known', f), 'utf8');

  it('the .well-known files are valid and name this app', () => {
    for (const site of sites) {
      const aasa = JSON.parse(read(site, 'apple-app-site-association'));
      const ids: string[] = aasa.applinks.details.flatMap((d: { appIDs: string[] }) => d.appIDs);
      expect(ids.every((id) => id.endsWith(`.${APP_ID}`))).toBe(true);
      expect(aasa.applinks.details[0].components.map((c: { '/': string }) => c['/'])).toEqual(['/app/*']);
      const links = JSON.parse(read(site, 'assetlinks.json'));
      expect(links[0].target.package_name).toBe(APP_ID);
    }
  });

  it('placeholders stay until the switch is on; once on, no placeholder is left', () => {
    const on = VERIFIED_LINK_HOSTS.length > 0 || app.ios.associatedDomains.length > 0 || app.android.intentFilters.length > 0;
    for (const site of sites) {
      const text = read(site, 'apple-app-site-association') + read(site, 'assetlinks.json');
      expect(/_NOT_SET/.test(text)).toBe(!on);
    }
    if (on) {
      expect(VERIFIED_LINK_HOSTS.length).toBeGreaterThan(0);
      expect(app.ios.associatedDomains).toEqual(VERIFIED_LINK_HOSTS.map((h) => `applinks:${h}`));
      const verifiedHosts = (app.android.intentFilters as { autoVerify?: boolean; data?: { scheme?: string; host?: string }[] }[])
        .filter((f) => f.autoVerify)
        .flatMap((f) => (f.data ?? []).filter((d) => d.scheme === 'https').map((d) => d.host));
      expect([...verifiedHosts].sort()).toEqual([...VERIFIED_LINK_HOSTS].sort());
    }
  });

  it('Vercel serves both files as application/json (the SPA rewrite does not apply to files that exist)', () => {
    for (const site of ['omega-app', 'omega']) {
      const v = JSON.parse(readFileSync(resolve(repo, 'infra/vercel', site, 'vercel.json'), 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
      for (const f of ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json']) {
        const rule = v.headers.find((h) => h.source === f);
        expect(rule?.headers.find((h) => h.key === 'Content-Type')?.value).toBe('application/json');
      }
    }
  });
});
