import { describe, expect, it } from 'vitest';
import { resolveDocLink, stripFrontmatter } from './markdown.tsx';

describe('docs markdown helpers', () => {
  it('strips frontmatter', () => {
    const r = stripFrontmatter('---\ntitle: A\nstatus: Design\n---\n# Body');
    expect(r.meta).toEqual({ title: 'A', status: 'Design' });
    expect(r.body).toBe('# Body');
  });
  it('rewrites relative .md links to /help routes and never passes javascript: through', () => {
    expect(resolveDocLink('missions.md', 'user/getting-started')).toEqual({ internal: true, href: '/help/user/missions' });
    expect(resolveDocLink('../developers/sdk.md#install', 'user/x')).toEqual({ internal: true, href: '/help/developers/sdk#install' });
    expect(resolveDocLink('https://example.org', 'user/x')).toEqual({ internal: false, href: 'https://example.org' });
    expect(resolveDocLink('javascript:alert(1)', 'user/x')).toEqual({ internal: false, href: '#' });
  });
});
