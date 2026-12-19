import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getFeature, type FeatureId } from '@omega/domain';
import { MORE_GROUPS, TAB_ITEMS, VISIBLE_TAB_ITEMS } from '../src/lib/nav';
import { STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';
import { routeForLink } from '../src/lib/linkRouting';
import { parseDeepLink, TABS } from '../src/lib/deeplink';

const app = path.resolve(__dirname, '../app');
const routeFile = (route: string) => {
  const p = route.split('?')[0]!.replace(/^\//, '') || 'index';
  const cands = [`${p}.tsx`, `${p}/index.tsx`, `(tabs)/${p}.tsx`, `(tabs)/${p}/index.tsx`];
  return cands.some((c) => fs.existsSync(path.join(app, c)));
};

describe('information architecture', () => {
  it('has exactly five tabs, each with a screen file', () => {
    expect(TAB_ITEMS.map((t) => t.label)).toEqual(['Home', 'Swap', 'Send', 'Privacy', 'More']);
    for (const t of TAB_ITEMS) expect(fs.existsSync(path.join(app, '(tabs)', `${t.name}.tsx`)), t.name).toBe(true);
  });

  it('the store build shows four tabs: no Privacy tab (privacy pools do not work on the phone)', () => {
    expect(VISIBLE_TAB_ITEMS.map((t) => t.label)).toEqual(STORE_BUILD_HIDES_UNFINISHED ? ['Home', 'Swap', 'Send', 'More'] : TAB_ITEMS.map((t) => t.label));
  });

  it('every More entry points to an existing screen and a real registry feature', () => {
    for (const g of MORE_GROUPS)
      for (const e of g.items) {
        expect(routeFile(e.route), e.route).toBe(true);
        if (e.feature) expect(() => getFeature(e.feature as FeatureId), e.feature).not.toThrow();
      }
  });

  it('reaches every feature the web app and extension offer', () => {
    const routes = new Set([...VISIBLE_TAB_ITEMS.map((t) => t.path), ...MORE_GROUPS.flatMap((g) => g.items.map((i) => i.route))]);
    if (!STORE_BUILD_HIDES_UNFINISHED) expect(routes.has('/privacy')).toBe(true);
    for (const r of ['/swap', '/move', '/bridge', '/hoodlock', '/rewards', '/security', '/wallet', '/vault/create', '/pair', '/settings', '/activity']) expect(routes.has(r), r).toBe(true);
    for (const f of ['/privacy', '/stealth', '/wallet/create', '/wallet/import', '/wallet/backup', '/receive', '/risk']) expect(routeFile(f), f).toBe(true);
  });

  it('deep links open every tab, and old tab names still resolve', () => {
    for (const t of TABS) {
      const r = routeForLink(parseDeepLink(`omega://open/${t}`));
      expect(r.startsWith('/link-rejected'), t).toBe(false);
      expect(routeFile(r), `${t} → ${r}`).toBe(true);
    }
  });
});
