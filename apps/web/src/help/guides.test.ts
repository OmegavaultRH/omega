import { describe, expect, it } from 'vitest';
import { GROUPS, GUIDES, guideHeadings } from './guides.ts';
import { ROUTES } from '../app/routes.ts';

describe('help guides', () => {
  const paths = new Set(ROUTES.map((r) => r.path));
  it('every guide has a unique slug, a group, a summary and at least two sections', () => {
    expect(new Set(GUIDES.map((g) => g.slug)).size).toBe(GUIDES.length);
    for (const g of GUIDES) {
      expect(GROUPS.map((x) => x.id)).toContain(g.group);
      expect(g.summary.length).toBeGreaterThan(20);
      expect(guideHeadings(g).length).toBeGreaterThanOrEqual(2);
    }
  });
  it('every link opens a real guide or a real page', () => {
    for (const g of GUIDES) {
      for (const m of g.body.matchAll(/\]\(([^)\s]+)\)/g)) {
        const href = m[1]!;
        if (href.startsWith('guide:')) expect(GUIDES.some((x) => x.slug === href.slice(6)), `${g.slug} → ${href}`).toBe(true);
        else if (href.startsWith('/')) expect(paths.has(href), `${g.slug} → ${href}`).toBe(true);
        else expect(href, `${g.slug} → ${href}`).toMatch(/^https:\/\/(app\.|docs\.)?omegavault\.tech/);
      }
      if (g.open) expect(paths.has(g.open.to), `${g.slug} open → ${g.open.to}`).toBe(true);
    }
  });
  it('no guide points to the removed privacy page', () => {
    for (const g of GUIDES) expect(g.body + (g.open?.to ?? '')).not.toMatch(/\]\(\/privacy|to: '\/privacy/);
  });
});
