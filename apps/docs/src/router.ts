import { useSyncExternalStore } from 'react';

export const normalize = (p: string) => {
  let s = p.replace(/\/index\.html$/, '').replace(/\/+$/, '');
  if (!s) s = '/';
  return s;
};

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
if (typeof window !== 'undefined') window.addEventListener('popstate', emit);

export function navigate(href: string) {
  const u = new URL(href, location.href);
  if (u.pathname === location.pathname && u.hash && u.search === location.search) {
    history.pushState(null, '', u.hash);
  } else {
    history.pushState(null, '', u.pathname + u.search + u.hash);
  }
  emit();
}

const snap = () => location.pathname + '\u0000' + location.hash;
export function useLocation(): { path: string; hash: string } {
  const s = useSyncExternalStore((cb) => (listeners.add(cb), () => listeners.delete(cb)), snap, snap);
  const [p, h] = s.split('\u0000');
  return { path: normalize(p ?? '/'), hash: decodeURIComponent((h ?? '').replace(/^#/, '')) };
}
