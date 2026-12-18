import { useEffect, useState } from 'react';
import { LEGAL_PAGES } from '../content/meta.ts';
import { Markdown, stripFrontmatter } from '../lib/markdown.tsx';
import { Link } from '../lib/router.tsx';
import NotFound from './NotFound.tsx';

// Legal pages owned by the docs track; read at build time, never edited here.
const files = import.meta.glob('../../../docs/content/legal/*.md', { query: '?raw', import: 'default' }) as Record<string, () => Promise<string>>;

export default function Legal({ slug }: { slug: string }) {
  const page = LEGAL_PAGES.find((l) => l.slug === slug);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    if (!page) return;
    const key = Object.keys(files).find((k) => k.endsWith(`/${page.file}.md`));
    if (key) void files[key]!().then(setSrc);
  }, [page]);
  if (!page) return <NotFound />;
  const doc = src ? stripFrontmatter(src) : null;
  return (
    <div className="page page-top legal">
      <nav className="legal-nav" aria-label="Legal pages">
        {LEGAL_PAGES.map((l) => <Link key={l.slug} to={`/legal/${l.slug}`} className="chip" aria-current={l.slug === slug ? 'page' : undefined}>{l.title}</Link>)}
      </nav>
      <article className="doc prose">{doc ? <Markdown source={doc.body} shift={0} /> : <p className="micro muted">Loading…</p>}</article>
    </div>
  );
}
