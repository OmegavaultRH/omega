/**
 * Where a link inside a docs page (Markdown) should point on this site. Legal pages go to their /legal/ route,
 * status pages to /status, and any other docs page (user/, developers/, reference/, legal/) to the same path on the
 * public docs portal. Returns null when the target is not a docs page we know.
 */
export function docsLink(href: string, legal: readonly { slug: string; file: string }[], docsUrl: string): string | null {
  if (/^https?:/.test(href)) return href;
  const [path = '', anchor = ''] = href.split('#');
  const file = path.split('/').pop()?.replace(/\.md$/, '') ?? '';
  const l = legal.find((x) => x.file === file);
  if (l) return `/legal/${l.slug}${anchor ? '#' + anchor : ''}`;
  if (path.includes('status/')) return '/status';
  const m = /(?:^|\/)(user|developers|reference|legal)\/([a-z0-9-]+)\.md$/.exec(path);
  if (m) return `${docsUrl.replace(/\/$/, '')}/${m[1]}/${m[2]}${anchor ? '#' + anchor : ''}`;
  return null;
}
