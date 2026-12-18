import { createContext, useCallback, useContext, useEffect, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { hashToId } from './fragment.ts';

/** Tiny history router: the site has a handful of routes, so no dependency is needed. */
interface RouterValue { path: string; hash: string; navigate: (to: string, opts?: { replace?: boolean }) => void }
const Ctx = createContext<RouterValue>({ path: '/', hash: '', navigate: () => {} });

function read() { return { path: normalize(location.pathname), hash: location.hash }; }
export function normalize(p: string): string { return p.length > 1 ? p.replace(/\/+$/, '') : p; }

export function RouterProvider({ children }: { children: ReactNode }) {
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const on = () => setLoc(read());
    addEventListener('popstate', on);
    return () => removeEventListener('popstate', on);
  }, []);
  const navigate = useCallback((to: string, opts?: { replace?: boolean }) => {
    const url = new URL(to, location.href);
    if (url.origin !== location.origin) { location.href = to; return; }
    const samePath = normalize(url.pathname) === normalize(location.pathname);
    history[opts?.replace ? 'replaceState' : 'pushState'](null, '', url.pathname + url.search + url.hash);
    setLoc(read());
    if (url.hash) {
      requestAnimationFrame(() => {
        const el = document.getElementById(hashToId(url.hash));
        if (el) { el.scrollIntoView({ block: 'start' }); focusTarget(el); }
      });
    } else if (!samePath) {
      scrollTo(0, 0);
      requestAnimationFrame(() => { const m = document.getElementById('main'); if (m) focusTarget(m); });
    }
  }, []);
  return <Ctx.Provider value={{ ...loc, navigate }}>{children}</Ctx.Provider>;
}

function focusTarget(el: HTMLElement) {
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}

export const useRouter = () => useContext(Ctx);

export function Link({ to, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const { navigate } = useRouter();
  const external = /^(https?:|mailto:)/.test(to) && !to.startsWith(location.origin);
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || external || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...(external ? { rel: 'noopener noreferrer' } : {})} {...rest} />;
}
