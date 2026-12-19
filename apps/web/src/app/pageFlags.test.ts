import { describe, expect, it } from 'vitest';
import { ROUTES } from './routes.ts';
import { NAV } from '../glass/nav.ts';
import { GUIDES } from '../help/guides.ts';
import { TRANSPARENCY_PAGE_OPEN } from './pageFlags.ts';

describe('Transparency page hidden until Omega has users and earned fees (owner 2026-12-19)', () => {
  it('has no route, nav item or help link while closed', () => {
    expect(TRANSPARENCY_PAGE_OPEN).toBe(false);
    expect(ROUTES.some((r) => r.path === '/transparency')).toBe(false);
    expect(JSON.stringify(NAV)).not.toContain('/transparency');
    expect(JSON.stringify(GUIDES)).not.toContain('/transparency');
  });
});
