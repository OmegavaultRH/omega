import { Fragment, type ReactNode } from 'react';
import { Link } from './router.tsx';
import { LEGAL_PAGES } from '../content/meta.ts';
import { DOCS_URL } from '../config.ts';
import { docsLink } from './docsLink.ts';

/**
 * Small, safe Markdown renderer for the docs pages (headings, paragraphs, lists, blockquotes, tables, :::details,
 * code, bold, italics, links). Produces React elements only: no HTML injection.
 * Links to other docs pages are rewritten to site routes when one exists, otherwise to the public docs portal
 * (docs.omegavault.tech); anything else is printed as text.
 */
export function stripFrontmatter(md: string): { meta: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(md);
  if (!m) return { meta: {}, body: md };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return { meta, body: md.slice(m[0].length) };
}

const route = (href: string): string | null => docsLink(href, LEGAL_PAGES, DOCS_URL);

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
  let last = 0, m: RegExpExecArray | null, k = key;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith('**')) out.push(<strong key={k++}>{inline(t.slice(2, -2), k * 100)}</strong>);
    else if (t.startsWith('`')) out.push(<code key={k++}>{t.slice(1, -1)}</code>);
    else if (t.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      const to = route(lm[2]!);
      if (!to) out.push(<span key={k++} className="doc-ref" title="Not a public page">{inline(lm[1]!, k * 100)}</span>);
      else if (to.startsWith('http')) out.push(<a key={k++} className="textlink" href={to} target="_blank" rel="noopener noreferrer">{inline(lm[1]!, k * 100)}</a>);
      else out.push(<Link key={k++} className="textlink" to={to}>{inline(lm[1]!, k * 100)}</Link>);
    } else out.push(<em key={k++}>{inline(t.slice(1, -1), k * 100)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** `shift` moves heading levels down (default 1: the page owns its h1). Use 0 when the document's own `#` is the page title. */
export function Markdown({ source, shift = 1 }: { source: string; shift?: 0 | 1 }) {
  const lines = source.replace(/\r/g, '').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;
  const para: string[] = [];
  const flush = () => { if (para.length) { blocks.push(<p key={k++}>{inline(para.join(' '))}</p>); para.length = 0; } };
  while (i < lines.length) {
    const l = lines[i]!;
    if (!l.trim()) { flush(); i++; continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) { flush(); const lvl = Math.min(4, h[1]!.length + shift); const H = `h${lvl}` as 'h2'; blocks.push(<H key={k++}>{inline(h[2]!)}</H>); i++; continue; }
    if (l.startsWith(':::details')) {
      flush(); const title = l.replace(':::details', '').trim() || 'Details'; const inner: string[] = []; i++;
      while (i < lines.length && !lines[i]!.startsWith(':::')) inner.push(lines[i++]!);
      i++; blocks.push(<details key={k++}><summary>{title}</summary><Markdown source={inner.join('\n')} /></details>); continue;
    }
    if (l.startsWith('>')) {
      flush(); const q: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) q.push(lines[i++]!.replace(/^>\s?/, ''));
      blocks.push(<blockquote key={k++}><Markdown source={q.join('\n')} /></blockquote>); continue;
    }
    if (l.startsWith('|')) {
      flush(); const rows: string[][] = [];
      while (i < lines.length && lines[i]!.startsWith('|')) { const r = lines[i++]!; if (/^\|[\s:|-]+\|$/.test(r)) continue; rows.push(r.slice(1, -1).split('|').map((c) => c.trim())); }
      const [head, ...body] = rows;
      blocks.push(<div className="table-wrap" key={k++}><table className="ledger"><thead><tr>{head!.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead><tbody>{body.map((r, j) => <tr key={j}>{r.map((c, n) => <td key={n}>{inline(c)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    if (/^(\s*)([-*]|\d+\.)\s+/.test(l)) {
      flush(); const ordered = /^\s*\d+\./.test(l); const items: string[] = [];
      while (i < lines.length && /^(\s*)([-*]|\d+\.)\s+/.test(lines[i]!)) {
        let item = lines[i++]!.replace(/^(\s*)([-*]|\d+\.)\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !/^(\s*)([-*]|\d+\.)\s+/.test(lines[i]!)) item += ' ' + lines[i++]!.trim();
        items.push(item);
      }
      const L = ordered ? 'ol' : 'ul';
      blocks.push(<L key={k++}>{items.map((t, j) => <li key={j}>{inline(t)}</li>)}</L>); continue;
    }
    if (l.startsWith('```')) {
      flush(); const code: string[] = []; i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) code.push(lines[i++]!);
      i++; blocks.push(<pre key={k++}><code>{code.join('\n')}</code></pre>); continue;
    }
    para.push(l.trim()); i++;
  }
  flush();
  return <Fragment>{blocks}</Fragment>;
}
