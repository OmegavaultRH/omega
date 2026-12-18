/**
 * Minimal, safe Markdown → React renderer for the docs content (no HTML passthrough, no dangerouslySetInnerHTML).
 * Supports: frontmatter (stripped), headings, paragraphs, lists, fenced code, blockquotes, tables, :::details,
 * inline code / bold / italic / links. Relative .md links are rewritten to /help/<slug>.
 */
import type { ReactNode } from 'react';

export function stripFrontmatter(src: string): { meta: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: src.slice(m[0].length) };
}

export function resolveDocLink(href: string, currentSlug: string): { internal: boolean; href: string } {
  if (/^https?:\/\//.test(href)) return { internal: false, href };
  if (href.startsWith('#')) return { internal: true, href };
  const [path, hash] = href.split('#');
  if (!path!.endsWith('.md')) return { internal: false, href: '#' };
  const base = currentSlug.split('/').slice(0, -1);
  for (const part of path!.replace(/\.md$/, '').split('/')) {
    if (part === '..') base.pop();
    else if (part !== '.') base.push(part);
  }
  return { internal: true, href: `/help/${base.join('/')}${hash ? '#' + hash : ''}` };
}

type LinkRender = (href: string, children: ReactNode, key: string) => ReactNode;

export function inline(text: string, link: LinkRender, keyBase = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[([^\]]+)\]\(([^)\s]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${keyBase}-${n++}`;
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(m[2].slice(2, -2), link, k)}</strong>);
    else if (m[3]) out.push(<em key={k}>{m[3].slice(1, -1)}</em>);
    else if (m[4]) out.push(link(m[6]!, inline(m[5]!, link, k), k));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function renderMarkdown(src: string, link: LinkRender): ReactNode[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;
  const key = () => `b${k++}`;
  const isBlockStart = (l: string) => /^(#{1,6}\s|```|>|\s*[-*]\s|\s*\d+\.\s|:::|\|)/.test(l);
  while (i < lines.length) {
    const l = lines[i]!;
    if (!l.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) {
      const level = Math.min(4, h[1]!.length + 1);
      const Tag = `h${level}` as 'h2';
      const id = h[2]!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      out.push(<Tag key={key()} id={id}>{inline(h[2]!, link)}</Tag>);
      i++;
      continue;
    }
    if (l.startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) buf.push(lines[i++]!);
      i++;
      out.push(<pre key={key()}><code>{buf.join('\n')}</code></pre>);
      continue;
    }
    if (l.startsWith(':::')) {
      const title = l.replace(/^:::\s*details\s*/, '').trim() || 'Details';
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith(':::')) buf.push(lines[i++]!);
      i++;
      out.push(
        <details key={key()}>
          <summary>{title}</summary>
          {renderMarkdown(buf.join('\n'), link)}
        </details>,
      );
      continue;
    }
    if (l.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) buf.push(lines[i++]!.replace(/^>\s?/, ''));
      out.push(<blockquote key={key()}>{renderMarkdown(buf.join('\n'), link)}</blockquote>);
      continue;
    }
    if (l.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.startsWith('|')) {
        const cells = lines[i++]!.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        rows.push(cells);
      }
      const [head, ...body] = rows;
      out.push(
        <table key={key()}>
          <thead>
            <tr>{head!.map((c, j) => <th key={j}>{inline(c, link)}</th>)}</tr>
          </thead>
          <tbody>
            {body.map((r, ri) => (
              <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c, link)}</td>)}</tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    const ul = /^\s*[-*]\s+/;
    const ol = /^\s*\d+\.\s+/;
    if (ul.test(l) || ol.test(l)) {
      const ordered = ol.test(l);
      const items: string[] = [];
      while (i < lines.length && (ordered ? ol : ul).test(lines[i]!)) {
        let item = lines[i++]!.replace(ordered ? ol : ul, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !ul.test(lines[i]!) && !ol.test(lines[i]!)) item += ' ' + lines[i++]!.trim();
        items.push(item);
      }
      const List = ordered ? 'ol' : 'ul';
      out.push(<List key={key()}>{items.map((t, j) => <li key={j}>{inline(t, link)}</li>)}</List>);
      continue;
    }
    const buf: string[] = [l];
    i++;
    while (i < lines.length && lines[i]!.trim() && !isBlockStart(lines[i]!)) buf.push(lines[i++]!);
    out.push(<p key={key()}>{inline(buf.join(' '), link)}</p>);
  }
  return out;
}
