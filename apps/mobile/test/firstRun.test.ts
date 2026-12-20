/**
 * First run in the store build, walked in code: every link in the app opens a real screen, no link the store build
 * shows leads to a hidden route, the path onboarding → create or import a wallet → Home → vault → Settings is there,
 * and every screen on it has a way back or forward. The links are read from the source as the store build renders it
 * (test/storeView.ts drops the branches a true store-build flag never runs).
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { MORE_GROUPS, VISIBLE_TAB_ITEMS } from '../src/lib/nav';
import { STORE_BUILD_HIDDEN_ROUTES, STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';
import { ROOT, SCREENS, shipped, skipGroup } from './storeView';

/** The screen file for a route ('/vault/create?x=1' → app/vault/create.tsx), or null when there is none. */
function screenFor(route: string): string | null {
  const p = route.split('?')[0]!.replace(/^\//, '').replace(/\/$/, '') || 'index';
  for (const c of [`${p}.tsx`, `${p}/index.tsx`, `(tabs)/${p}.tsx`, `(tabs)/${p}/index.tsx`]) if (existsSync(path.join(ROOT, 'app', c))) return `app/${c}`;
  return null;
}
const pathOf = (route: string) => route.split('?')[0]!.replace(/\/$/, '') || '/';

/**
 * Route strings a file links to, in its store-build view: router.push / replace / navigate (and onboarding's finish),
 * <Redirect href>, `route:` fields. src/lib/nav.ts is left out: More shows its store-build list, MORE_GROUPS.
 */
function linksIn(file: string): string[] {
  const s = shipped(file);
  const chunks: string[] = [];
  for (const m of s.matchAll(/\b(router\.(push|replace|navigate)|finish)\(/g)) chunks.push(s.slice(m.index!, skipGroup(s, m.index! + m[0].length - 1)));
  for (const m of s.matchAll(/<Redirect\s+href=("[^"]*"|\{[^}]*\})/g)) chunks.push(m[1]!);
  for (const m of s.matchAll(/\broute:\s*('[^']*'|`[^`]*`)/g)) chunks.push(m[1]!);
  for (const m of s.matchAll(/^const ROUTE\b.*$/gm)) chunks.push(m[0]);
  const out: string[] = [];
  for (const c of chunks) for (const q of c.matchAll(/(['"`])(\/[^'"`\s]*)\1/g)) out.push(q[2]!.replace(/\$\{[^}]*\}/g, 'x'));
  return out;
}

const UI = SCREENS.filter((f) => f.startsWith('src/') && f !== 'src/lib/nav.ts');
const APP = SCREENS.filter((f) => f.startsWith('app/') && !/\/_layout\.tsx$|\+native-intent\.tsx$/.test(f));
/** Links shown on every screen that uses them (shared UI: sign sheet, review, status model). */
const SHARED = UI.flatMap((f) => linksIn(f).map((to) => ({ from: f, to })));
const HOME = 'app/(tabs)/index.tsx';

/** Store-build navigation graph: screen file → the screen files it opens. */
function graph(): Map<string, Set<string>> {
  const g = new Map<string, Set<string>>();
  const add = (from: string, route: string) => {
    const f = screenFor(route);
    if (f) (g.get(from) ?? g.set(from, new Set()).get(from)!).add(f);
  };
  for (const f of APP) {
    for (const to of linksIn(f)) add(f, to);
    for (const e of SHARED) add(f, e.to);
    // The tab bar is on every tab screen; More lists the store build's entries.
    if (f.startsWith('app/(tabs)/')) for (const t of VISIBLE_TAB_ITEMS) add(f, t.path);
  }
  for (const grp of MORE_GROUPS) for (const e of grp.items) add('app/(tabs)/more.tsx', e.route);
  return g;
}

function reachableFrom(start: string, g: Map<string, Set<string>>): Set<string> {
  const seen = new Set([start]);
  const todo = [start];
  while (todo.length) for (const n of g.get(todo.pop()!) ?? []) if (!seen.has(n)) (seen.add(n), todo.push(n));
  return seen;
}

describe('first run in the store build: no dead links, no hidden routes, no dead ends', () => {
  it('finds the links (self-check of the link reader)', () => {
    expect(linksIn('app/onboarding.tsx')).toEqual(expect.arrayContaining(['/wallet/create', '/wallet/import', '/connect', '/', '/pair']));
    expect(linksIn(HOME)).toEqual(expect.arrayContaining(['/onboarding', '/wallet/create', '/vault/create', '/settings']));
    expect(linksIn('src/core/model.ts')).toEqual(expect.arrayContaining(['/vault/create', '/vault/manage', '/connect']));
  });

  it('every link in the app opens a screen that exists', () => {
    const dead = [...APP, ...UI].flatMap((f) => linksIn(f).filter((to) => !screenFor(to)).map((to) => `${f} → ${to}`));
    expect(dead).toEqual([]);
  });

  it('no link the store build shows opens a hidden route (the demo-only vault send is opened only in demo mode)', () => {
    expect(STORE_BUILD_HIDES_UNFINISHED).toBe(true);
    // Their own files: the Privacy tab redirects to Stealth addresses; the demo vault send links to itself.
    const own = new Set([...STORE_BUILD_HIDDEN_ROUTES].map((r) => screenFor(r)));
    const bad = [...APP, ...UI]
      .filter((f) => !own.has(f))
      .flatMap((f) => linksIn(f).map((to) => ({ f, to })))
      .filter(({ to }) => STORE_BUILD_HIDDEN_ROUTES.has(pathOf(to)) && !/[?&]demo=1\b/.test(to))
      .map(({ f, to }) => `${f} → ${to}`);
    expect(bad).toEqual([]);
  });

  it('a new user reaches the whole first-run path from the first screen', () => {
    const g = graph();
    // A fresh install opens Home, which sends a user who has not been onboarded to the introduction.
    expect(g.get(HOME)?.has('app/onboarding.tsx')).toBe(true);
    const edges: [string, string][] = [
      ['app/onboarding.tsx', 'app/wallet/create.tsx'],
      ['app/onboarding.tsx', 'app/wallet/import.tsx'],
      ['app/wallet/create.tsx', HOME],
      ['app/wallet/import.tsx', HOME],
      [HOME, 'app/wallet/backup.tsx'],
      [HOME, 'app/vault/create.tsx'],
      ['app/vault/create.tsx', 'app/vault/manage.tsx'],
      ['app/vault/manage.tsx', 'app/vault/recover.tsx'],
      [HOME, 'app/settings.tsx'],
      ['app/(tabs)/more.tsx', 'app/settings.tsx'],
    ];
    for (const [a, b] of edges) expect(g.get(a)?.has(b), `${a} → ${b}`).toBe(true);
    const reach = reachableFrom(HOME, g);
    for (const f of ['app/onboarding.tsx', 'app/wallet/create.tsx', 'app/wallet/import.tsx', 'app/wallet/backup.tsx', 'app/vault/create.tsx', 'app/vault/manage.tsx', 'app/vault/recover.tsx', 'app/vault/words.tsx', 'app/settings.tsx', 'app/wipe.tsx', 'app/connect.tsx', 'app/pair/scan.tsx'])
      expect(reach.has(f), f).toBe(true);
    // Every store-build tab and More entry is reachable too.
    for (const r of [...VISIBLE_TAB_ITEMS.map((t) => t.path), ...MORE_GROUPS.flatMap((x) => x.items.map((e) => e.route))]) expect(reach.has(screenFor(r)!), r).toBe(true);
  });

  it('the official bridge is reachable and its "Claim is ready" state on Home opens it', () => {
    const g = graph();
    expect(g.get(HOME)?.has('app/bridge.tsx'), 'Home → Bridge').toBe(true);
    const home = shipped('app/(tabs)/index.tsx');
    expect(home).toContain('<OfficialBridgeCard');
    expect(home).toMatch(/Claim is ready/);
    expect(home).toContain("onOpen={() => router.push('/bridge')}");
    // The official route has its own button in the store build (no comparison-only text, no teaser).
    const bridge = shipped('app/bridge.tsx');
    expect(bridge).toContain('label="Use the official bridge"');
    expect(bridge).not.toMatch(/Shown to compare|use app\.omegavault\.tech/);
    expect(bridge).toContain('<OfficialTransfers');
  });

  it('every screen a user can reach has a way back or forward', () => {
    const reach = reachableFrom(HOME, graph());
    const stuck = [...reach].filter((f) => {
      const s = shipped(f);
      if (/<Redirect\s+href=/.test(s) && !/<Screen\b/.test(s)) return false; // an old route that forwards
      if (f.startsWith('app/(tabs)/')) return false; // the tab bar is always there
      if (f === 'app/onboarding.tsx') return !/router\.replace\(/.test(s); // ends in the start choices
      // Every other screen uses the shared Screen header, whose Back goes back (or Home when there is no history).
      return !/<Screen\b/.test(s) || /back=\{false\}/.test(s);
    });
    expect(stuck).toEqual([]);
  });
});
