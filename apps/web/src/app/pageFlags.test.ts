import { describe, expect, it } from 'vitest';
import { ROUTES } from './routes.ts';
import { NAV } from '../glass/nav.ts';
import { GUIDES } from '../help/guides.ts';
import { PRIVACY_TOOLS_OPEN, privacyToolsRouted, TRANSPARENCY_PAGE_OPEN } from './pageFlags.ts';

describe('Transparency page hidden until Omega has users and earned fees (owner 2026-12-19)', () => {
  it('has no route, nav item or help link while closed', () => {
    expect(TRANSPARENCY_PAGE_OPEN).toBe(false);
    expect(ROUTES.some((r) => r.path === '/transparency')).toBe(false);
    expect(JSON.stringify(NAV)).not.toContain('/transparency');
    expect(JSON.stringify(GUIDES)).not.toContain('/transparency');
  });
});

describe('Privacy tools page hidden in the web app (owner 2026-12-17)', () => {
  it('/privacy opens the guide; only a non-production build with VITE_PRIVACY_TOOLS=on routes the tools', () => {
    expect(PRIVACY_TOOLS_OPEN).toBe(false);
    expect(ROUTES.find((r) => r.path === '/privacy')!.hint).toBe('Moved to Help');
    expect(JSON.stringify(NAV)).not.toContain("'/privacy'");
    expect(privacyToolsRouted(false, 'production', 'on')).toBe(false);
    expect(privacyToolsRouted(false, 'forkdeployed', 'on')).toBe(true);
    expect(privacyToolsRouted(false, 'forkdeployed', undefined)).toBe(false);
    expect(privacyToolsRouted(true, 'production', undefined)).toBe(true);
  });
});
