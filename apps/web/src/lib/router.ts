/**
 * Tiny History-API router (no dependency). Patterns: "/swap", "/review/:jobId", "/help/*".
 * Focus management lives in the outlet (ui/Shell.tsx): after navigation the page <h1> receives focus and the
 * route title is announced in a polite live region.
 */
import { createStore, useStore } from './store.ts';

export interface Location {
  pathname: string;
  search: string;
  hash: string;
}

const read = (): Location =>
  typeof window === 'undefined' ? { pathname: '/', search: '', hash: '' } : { pathname: window.location.pathname, search: window.location.search, hash: window.location.hash };

export const locationStore = createStore<Location>(read());
/** Increments on every in-app navigation (not on first load): the outlet moves focus only when > 0. */
export const navCount = createStore(0);

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    locationStore.set(read());
    navCount.set((n) => n + 1);
  });
}

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (typeof window === 'undefined') return;
  const url = new URL(to, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error('navigate() is same-origin only');
  const cur = read();
  if (url.pathname === cur.pathname && url.search === cur.search && url.hash === cur.hash) return;
  if (opts.replace) window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  else window.history.pushState(null, '', url.pathname + url.search + url.hash);
  locationStore.set(read());
  navCount.set((n) => n + 1);
  if (!url.hash) window.scrollTo({ top: 0 });
}

export function useLocation(): Location {
  return useStore(locationStore);
}

export function useSearchParam(name: string): string | null {
  const loc = useLocation();
  return new URLSearchParams(loc.search).get(name);
}

export type Params = Record<string, string>;

/** Match a pattern against a pathname. Returns params or null. */
export function matchPath(pattern: string, pathname: string): Params | null {
  const norm = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
  const pp = norm(pattern).split('/');
  const ap = norm(pathname).split('/');
  const params: Params = {};
  for (let i = 0; i < pp.length; i++) {
    const seg = pp[i]!;
    if (seg === '*') {
      // A malformed escape (/help/%E0%A4%A) threw during render and blanked the app (red team RT-W3).
      try {
        params['*'] = ap.slice(i).map(decodeURIComponent).join('/');
      } catch {
        return null;
      }
      return params;
    }
    const a = ap[i];
    if (a === undefined) return null;
    if (seg.startsWith(':')) {
      if (a === '') return null;
      try {
        params[seg.slice(1)] = decodeURIComponent(a);
      } catch {
        return null;
      }
    } else if (seg !== a) return null;
  }
  return ap.length === pp.length ? params : null;
}

/** Whether a link should be handled in-app (plain left click without modifiers). */
export function isPlainClick(e: { button: number; metaKey: boolean; altKey: boolean; ctrlKey: boolean; shiftKey: boolean; defaultPrevented: boolean }): boolean {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey;
}
