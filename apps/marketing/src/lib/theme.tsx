import { useCallback, useEffect, useState } from 'react';

/**
 * Site theme: Omega Glass dark ("graphite") by default, light ("paper") on request. The choice is saved in this
 * browser only (localStorage omega.site.theme) and applied before first paint by public/theme.js.
 */
export type SiteTheme = 'graphite' | 'paper';
const KEY = 'omega.site.theme';
const COLOR: Record<SiteTheme, string> = { graphite: '#0a0b0d', paper: '#f3f4f7' };

const current = (): SiteTheme => (document.documentElement.dataset.theme === 'paper' ? 'paper' : 'graphite');

export function applyTheme(t: SiteTheme) {
  const d = document.documentElement;
  // A short class lets colours cross-fade instead of snapping (no transition under reduced motion: glass.css).
  d.classList.add('theme-shift');
  d.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', COLOR[t]);
  window.setTimeout(() => d.classList.remove('theme-shift'), 450);
}

export function useTheme() {
  const [theme, setTheme] = useState<SiteTheme>(current);
  useEffect(() => { if (document.documentElement.dataset.theme !== theme) applyTheme(theme); }, [theme]);
  const toggle = useCallback(() => {
    setTheme((t) => {
      const n: SiteTheme = t === 'paper' ? 'graphite' : 'paper';
      try { localStorage.setItem(KEY, n); } catch { /* private mode */ }
      applyTheme(n);
      return n;
    });
  }, []);
  return { theme, toggle };
}

const Sun = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
  </svg>
);
const Moon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
  </svg>
);

export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const dark = theme === 'graphite';
  return (
    <button type="button" className="mk-iconbtn theme-toggle" onClick={toggle} aria-pressed={!dark} aria-label="Light theme" title={dark ? 'Switch to light' : 'Switch to dark'}>
      {dark ? <Moon /> : <Sun />}
    </button>
  );
}
