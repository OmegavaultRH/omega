/**
 * The public privacy policy (apps/marketing /privacy-policy) must say what the code does. If a host is added to a
 * connect-src list or a key to the extension's storage allow-list, this fails until the policy is updated.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EXTENSION_RPCS, EXTENSION_PARTNER_APIS, EXTENSION_OMEGA_API, PRIVACY_SERVICE_ORIGINS, extensionPagesCsp } from '../../apps/extension/src/shared/csp.ts';
import { LOCAL_KEYS } from '../../apps/extension/src/shared/store.ts';
import { PUBLIC_RPCS, PARTNER_APIS } from '../../apps/web/csp.config.ts';
import { EXTENSION_HOSTS, EXTENSION_LOCAL_DATA, SITE_HOSTS, SITE_LOCAL_DATA, WEB_APP_EXTRA_HOSTS } from '../../apps/marketing/src/content/privacyPolicy.ts';

const root = join(import.meta.dirname, '../..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|html)$/.test(f) && !/\.test\.ts$/.test(f) ? [p] : [];
  });

describe('privacy policy matches the code', () => {
  it('extension hosts = the extension connect-src, exactly', () => {
    // Every release build sets privacy: true (scripts/build.mjs), so the privacy services are part of connect-src.
    expect(EXTENSION_HOSTS.map((h) => h.host).sort()).toEqual([...EXTENSION_RPCS, ...EXTENSION_PARTNER_APIS, ...EXTENSION_OMEGA_API, ...PRIVACY_SERVICE_ORIGINS].sort());
    const csp = extensionPagesCsp([], { privacy: true });
    for (const h of EXTENSION_HOSTS) expect(csp).toContain(h.host);
  });

  it('website storage table = every localStorage key the marketing site uses, exactly', () => {
    const keys = new Set<string>();
    for (const f of files(join(root, 'apps/marketing/src'))) {
      const src = readFileSync(f, 'utf8');
      if (!/localStorage/.test(src)) continue;
      for (const m of src.matchAll(/const KEY = '([^']+)'/g)) keys.add(m[1]!);
    }
    expect(SITE_LOCAL_DATA.map((d) => d.key).sort()).toEqual([...keys].sort());
  });

  it('extension storage table = LOCAL_KEYS, exactly', () => {
    expect(EXTENSION_LOCAL_DATA.map((d) => d.key).sort()).toEqual([...LOCAL_KEYS].sort());
  });

  it('web app hosts = extension hosts + every other production connect-src host (WalletConnect/ceremony are conditional and named in the text)', () => {
    const listed = new Set([...EXTENSION_HOSTS, ...WEB_APP_EXTRA_HOSTS].map((h) => h.host));
    for (const h of [...PUBLIC_RPCS, ...PARTNER_APIS]) expect(listed.has(h)).toBe(true);
    expect(WEB_APP_EXTRA_HOSTS.map((h) => h.host)).toContain('https://api.omegavault.tech');
    expect(SITE_HOSTS.map((h) => h.host)).toEqual(['https://api.omegavault.tech']);
  });

  it('no analytics, trackers or third-party script hosts in the site, the web app or the extension', () => {
    const banned = /googletagmanager|google-analytics|gtag\(|plausible\.io|posthog|segment\.(io|com)|mixpanel|hotjar|sentry\.io|amplitude|fullstory|clarity\.ms|fonts\.googleapis/i;
    const hits = ['apps/marketing/src', 'apps/web/src', 'apps/extension/src', 'apps/marketing/index.html', 'apps/web/index.html']
      .flatMap((p) => (p.endsWith('.html') ? [join(root, p)] : files(join(root, p))))
      .filter((f) => banned.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });

  it('the extension never uses chrome.storage.sync (the policy says nothing is synced)', () => {
    const hits = files(join(root, 'apps/extension/src')).filter((f) => /storage\.sync/.test(readFileSync(f, 'utf8').replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')));
    expect(hits).toEqual([]);
  });
});
