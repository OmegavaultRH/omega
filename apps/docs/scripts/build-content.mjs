#!/usr/bin/env node
// Build-time content pipeline for the OMEGA docs portal.
//
// Reads apps/docs/content (markdown + YAML frontmatter + index.json) and a fixed, read-only set of repo files
// (docs/architecture.md, docs/chain-support-matrix.md, services/api/openapi.json), renders sanitized HTML with `marked` (raw HTML is never passed through), and writes:
//   src/generated/manifest.json      nav, page meta, headings, prev/next
//   src/generated/pages/<key>.json   one rendered page each (lazy-loaded chunks)
//   src/generated/search.json        section-level full-text index (lazy-loaded)
//   public/raw/**                    copies of every source file, served read-only from dist/raw/
// It never writes outside apps/docs.

import { Marked } from 'marked';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const APP = resolve(here, '..');
const REPO = resolve(APP, '../..');
const CONTENT = resolve(APP, 'content');
const GEN = resolve(APP, 'src/generated');
const RAW = resolve(APP, 'public/raw');

// Same three words as AVAILABILITY_LABELS in packages/domain/src/maturity.ts.
const STATUSES = ['Live', 'Launching soon', 'Coming soon'];
const problems = []; // content problems (reported, never auto-fixed)
const warn = (m) => problems.push(m);

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const repoRel = (abs) => relative(REPO, abs).split('\\').join('/');
const mtimeOf = (abs) => statSync(abs).mtime.toISOString();

function parseFrontmatter(src, file) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (!m) return { data: {}, body: src };
  const data = {};
  for (const line of m[1].split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) { warn(`${file}: unparsed frontmatter line "${line}"`); continue; }
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    data[kv[1]] = /^\d+$/.test(v) ? Number(v) : v;
  }
  return { data, body: src.slice(m[0].length) };
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/&[a-z#0-9]+;/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

/** Plain text of markdown inline source (for search and heading text). */
function plain(md) {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_>#|]/g, ' ')
    .replace(/^:::.*$/gm, ' ')
    .replace(/-{3,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ------------------------------------------------------------------ page registry (source file -> route)
const pages = []; // { route, key, title, summary, status, section, group, source (abs), body, kind }
const byFile = new Map(); // abs path -> route

// Release switches (content/releases.json): one flag per thing that ships after its docs are written, such as
// "sdkOnNpm". In index.json and every content page, {{status:<flag>}} becomes "Live" when the flag is true and
// "Launching soon" when it is false, and the lines between ":::when <flag>" (or ":::unless <flag>") and ":::" are kept
// only when the flag is true (or false). Flipping the flag is the whole release step for the docs.
const RELEASES = JSON.parse(readFileSync(resolve(CONTENT, 'releases.json'), 'utf8'));
function applyReleases(src, file) {
  const flag = (name) => {
    if (typeof RELEASES[name] !== 'boolean') { warn(`${file}: unknown release switch "${name}" (content/releases.json)`); return false; }
    return RELEASES[name];
  };
  return src
    .replace(/^:::(when|unless)[ \t]+([A-Za-z0-9_]+)[ \t]*\n([\s\S]*?)^:::[ \t]*(?:\n|$)/gm, (_, kind, name, inner) => (flag(name) === (kind === 'when') ? inner : ''))
    .replace(/\{\{status:([A-Za-z0-9_]+)\}\}/g, (_, name) => (flag(name) ? 'Live' : 'Launching soon'));
}

const manifestSrc = JSON.parse(applyReleases(readFileSync(resolve(CONTENT, 'index.json'), 'utf8'), 'index.json'));
const routeFor = (slug) => (slug === 'status/index' ? '/status' : '/' + slug.replace(/\/index$/, ''));
const NAV_SECTION = { user: 'user', developers: 'developers', legal: 'legal', status: 'status', changelog: 'status' };

for (const sec of manifestSrc.sections) {
  for (const p of [...sec.pages].sort((a, b) => a.order - b.order)) {
    const abs = resolve(CONTENT, p.file);
    if (!existsSync(abs)) { warn(`index.json: ${p.file} does not exist`); continue; }
    const src = applyReleases(readFileSync(abs, 'utf8'), p.file);
    const { data, body } = parseFrontmatter(src, p.file);
    const status = data.status ?? p.status;
    if (!STATUSES.includes(status)) warn(`${p.file}: status "${status}" is not in the vocabulary`);
    if (data.status && data.status !== p.status) warn(`${p.file}: frontmatter status "${data.status}" differs from index.json "${p.status}" (frontmatter used)`);
    if (data.title && data.title !== p.title) warn(`${p.file}: frontmatter title "${data.title}" differs from index.json "${p.title}"`);
    const route = routeFor(p.slug);
    pages.push({
      route, title: data.title ?? p.title, summary: data.summary ?? p.summary, status,
      section: NAV_SECTION[sec.id] ?? sec.id, group: null, source: abs, body, kind: sec.id === 'legal' ? 'legal' : 'doc',
    });
    byFile.set(abs, route);
  }
}

// Repo reference documents (read-only imports).
const titleOf = (md, fallback) => (/^#\s+(.+)$/m.exec(md)?.[1] ?? fallback).trim();
const refDocs = [
  { abs: resolve(REPO, 'docs/architecture.md'), route: '/reference/architecture', group: 'Reference' },
  { abs: resolve(REPO, 'docs/chain-support-matrix.md'), route: '/reference/chain-support-matrix', group: 'Reference' },
];
// docs/adr/** are internal engineering records (review gates, open findings). They stay in
// the repository and are not published on the docs site (founder decision 2026-12-15).
// API reference goes first in the Reference group.
const OPENAPI = resolve(REPO, 'services/api/openapi.json');
if (existsSync(OPENAPI)) {
  pages.push({ route: '/reference/api', title: 'API endpoint reference', summary: '', status: 'Live', section: 'developers', group: 'Reference', source: OPENAPI, body: null, kind: 'openapi' });
  byFile.set(OPENAPI, '/reference/api');
}
for (const r of refDocs) {
  if (!existsSync(r.abs)) { warn(`reference source missing: ${repoRel(r.abs)}`); continue; }
  const body = readFileSync(r.abs, 'utf8');
  const title = titleOf(body, r.route.split('/').pop());
  // First prose paragraph after the H1 (not a list, table, quote, heading or code) serves as the summary.
  const paras = body.replace(/^#\s+.+$/m, '').replace(/```[\s\S]*?```/g, '').split(/\n\s*\n/).map((b) => b.trim());
  const h2s = paras.map((b, i) => (b.startsWith('## ') ? i : -1)).filter((i) => i >= 0);
  const prose = paras.slice(0, Math.min(6, h2s[1] ?? 6)).find((b) => b && !/^([-*+|>#]|\d+\.|:::)/.test(b) && plain(b).length > 60) ?? '';
  let firstPara = plain(prose) || `Repository document ${repoRel(r.abs)}, imported read-only at build time.`;
  if (firstPara.length > 200) {
    const cut = firstPara.slice(0, 200);
    const dot = cut.lastIndexOf('. ');
    firstPara = dot > 80 ? cut.slice(0, dot + 1) : cut.slice(0, cut.lastIndexOf(' ')) + '…';
  }
  pages.push({ route: r.route, title, summary: firstPara, status: null, section: 'developers', group: r.group, source: r.abs, body, kind: 'repo' });
  byFile.set(r.abs, r.route);
}

// ------------------------------------------------------------------ OpenAPI -> markdown
function openapiMarkdown(spec) {
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ');
  const refName = (ref) => ref.split('/').pop();
  const schemaStr = (s) => {
    if (!s) return '—';
    if (s.$ref) return '`' + refName(s.$ref) + '`';
    const parts = ['`' + (s.type ?? (s.oneOf ? 'oneOf' : s.anyOf ? 'anyOf' : 'object')) + '`'];
    if (s.enum) parts.push('one of ' + s.enum.map((e) => '`' + String(e) + '`').join(', '));
    if (s.pattern) parts.push('pattern `' + s.pattern + '`');
    if (s.default !== undefined) parts.push('default `' + JSON.stringify(s.default) + '`');
    if (s.minimum !== undefined) parts.push('min ' + s.minimum);
    if (s.maximum !== undefined) parts.push('max ' + s.maximum);
    return parts.join(' · ');
  };
  const ops = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(item)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
      ops.push({ path, method: method.toUpperCase(), op });
    }
  }
  const anchor = (o) => slugify(`${o.method} ${o.path}`);
  let md = `# ${spec.info?.title ?? 'API'}\n\n`;
  md += `Generated at build time from \`services/api/openapi.json\` (OpenAPI ${spec.openapi}, API version \`${spec.info?.version}\`). `;
  md += `Raw file: [openapi.json](/raw/services/api/openapi.json).\n\n`;
  if (spec.info?.summary) md += `${spec.info.summary}\n\n`;
  if (spec.info?.description) md += spec.info.description.split('\n\n').map((p) => p.trim()).join('\n\n') + '\n\n';
  md += `## Servers\n\n| URL | Description |\n| --- | --- |\n`;
  // The production host is listed first (the spec lists it too; this keeps older spec files correct).
  const PROD_API = 'https://api.omegavault.tech';
  if (!(spec.servers ?? []).some((s) => s.url === PROD_API)) md += `| \`${PROD_API}\` | production (paths start with \`/v1\`) |\n`;
  for (const s of spec.servers ?? []) md += `| \`${cell(s.url)}\` | ${cell(s.description)} |\n`;
  md += `\n## Endpoints\n\n| Method | Path | Tag | Summary |\n| --- | --- | --- | --- |\n`;
  for (const o of ops) md += `| \`${o.method}\` | [\`${cell(o.path)}\`](#${anchor(o)}) | ${cell((o.op.tags ?? []).join(', '))} | ${cell(o.op.summary)} |\n`;
  md += `\n## Endpoint detail\n\n`;
  for (const o of ops) {
    md += `### ${o.method} ${o.path}\n\n`;
    if (o.op.summary) md += `${o.op.summary}\n\n`;
    if (o.op.description) md += `${o.op.description}\n\n`;
    const params = o.op.parameters ?? [];
    if (params.length) {
      md += `| Parameter | In | Required | Schema | Description |\n| --- | --- | --- | --- | --- |\n`;
      for (const p of params) {
        const pp = p.$ref ? spec.components?.parameters?.[refName(p.$ref)] ?? { name: refName(p.$ref) } : p;
        md += `| \`${cell(pp.name)}\` | ${cell(pp.in)} | ${pp.required ? 'yes' : 'no'} | ${cell(schemaStr(pp.schema))} | ${cell(pp.description ?? '')} |\n`;
      }
      md += '\n';
    } else md += `No parameters.\n\n`;
    const rs = Object.entries(o.op.responses ?? {});
    if (rs.length) {
      md += `| Status | Description | Content |\n| --- | --- | --- |\n`;
      for (const [code, r] of rs) {
        const rr = r.$ref ? spec.components?.responses?.[refName(r.$ref)] ?? {} : r;
        const types = Object.entries(rr.content ?? {}).map(([ct, c]) => `\`${ct}\`${c.schema?.$ref ? ' → `' + refName(c.schema.$ref) + '`' : ''}`).join(', ');
        md += `| \`${code}\` | ${cell(rr.description ?? '')} | ${cell(types || '—')} |\n`;
      }
      md += '\n';
    }
  }
  const schemas = Object.entries(spec.components?.schemas ?? {});
  if (schemas.length) {
    md += `## Schemas\n\n| Name | Type | Properties |\n| --- | --- | --- |\n`;
    for (const [n, s] of schemas) md += `| \`${n}\` | \`${s.type ?? 'object'}\` | ${cell(Object.keys(s.properties ?? {}).map((k) => '`' + k + '`').join(', ') || '—')} |\n`;
    md += '\n';
  }
  return md;
}

// ------------------------------------------------------------------ renderer
const SAFE_SCHEME = /^(https?:|mailto:)/i;

function makeRenderer(ctx) {
  // ctx: { page, headings, ids:Set, links:[] }
  const marked = new Marked({ gfm: true, breaks: false, async: false });

  const resolveHref = (href) => {
    if (!href) return { kind: 'none' };
    const h = href.trim();
    if (/^#/.test(h)) return { kind: 'internal', href: h };
    if (/^\/raw\//.test(h)) return { kind: 'internal', href: h };
    if (SAFE_SCHEME.test(h)) return { kind: 'external', href: h };
    if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('//')) return { kind: 'unsafe', href: h };
    const [pathPart, hash] = h.split('#');
    const abs = resolve(dirname(ctx.page.source), decodeURI(pathPart));
    const route = byFile.get(abs);
    if (route) return { kind: 'internal', href: route + (hash ? '#' + hash : '') };
    if (existsSync(abs)) return { kind: 'repo', path: repoRel(abs) };
    return { kind: 'broken', href: h };
  };

  // Code spans that name a published repo document become links (rendering only; text unchanged).
  const codeLink = (text) => {
    const t = text.trim();
    if (!/^(docs|services)\/[\w./-]+\.(md|json)$/.test(t)) return null;
    return byFile.get(resolve(REPO, t)) ?? null;
  };

  const details = {
    name: 'details',
    level: 'block',
    start(src) { return src.match(/^:::details/m)?.index; },
    tokenizer(src) {
      const m = /^:::details[ \t]*([^\n]*)\n([\s\S]*?)\n:::[ \t]*(?:\n|$)/.exec(src);
      if (!m) return undefined;
      const token = { type: 'details', raw: m[0], summary: m[1].trim() || 'Details', tokens: [] };
      this.lexer.blockTokens(m[2], token.tokens);
      return token;
    },
    renderer(token) {
      return `<details class="doc-details"><summary><span class="doc-details__mark" aria-hidden="true"></span>${esc(token.summary)}</summary><div class="doc-details__body">${this.parser.parse(token.tokens)}</div></details>\n`;
    },
  };

  marked.use({
    extensions: [details],
    renderer: {
      // Raw HTML is never passed through: it is printed as text.
      html({ text }) { return esc(text); },
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const text = plain(tokens.map((t) => t.raw).join(''));
        let id = slugify(text) || 'section';
        let n = 1;
        while (ctx.ids.has(id)) id = `${slugify(text)}-${n++}`;
        ctx.ids.add(id);
        if (depth >= 2 && depth <= 3) ctx.headings.push({ id, text, depth });
        return `<h${depth} id="${id}" class="doc-h doc-h${depth}">${inner}<a class="doc-anchor" href="#${id}" aria-label="Link to section: ${esc(text)}">#</a></h${depth}>\n`;
      },
      code({ text, lang }) {
        const l = (lang ?? '').trim().split(/\s+/)[0] ?? '';
        if (l === 'mermaid') {
          return `<figure class="doc-diagram"><figcaption><span class="doc-code__lang">Diagram source · mermaid</span><span class="doc-diagram__note">Printed as source. No diagram runtime is shipped.</span></figcaption><pre class="doc-code" tabindex="0"><code>${esc(text)}</code></pre></figure>\n`;
        }
        return `<div class="doc-codeblock"><div class="doc-code__bar"><span class="doc-code__lang">${esc(l || 'text')}</span><button type="button" class="doc-copy" data-copy>Copy</button></div><pre class="doc-code" tabindex="0"><code${l ? ` data-lang="${esc(l)}"` : ''}>${esc(text)}</code></pre></div>\n`;
      },
      codespan({ text }) {
        // marked 18 (pinned) passes codespan text raw: escape it exactly once.
        const rawText = text;
        const safe = esc(rawText);
        const route = codeLink(rawText);
        return route ? `<a href="${route}" class="doc-codelink"><code>${safe}</code></a>` : `<code>${safe}</code>`;
      },
      blockquote({ tokens }) {
        const body = this.parser.parse(tokens);
        const raw = tokens.map((t) => t.raw).join('');
        const draft = /^\s*\*\*DRAFT\b/.test(raw);
        return `<blockquote class="doc-note${draft ? ' doc-note--draft' : ''}">${body}</blockquote>\n`;
      },
      table(token) {
        const head = token.header.map((c, i) => `<th scope="col"${token.align[i] ? ` class="ta-${token.align[i]}"` : ''}>${this.parser.parseInline(c.tokens)}</th>`).join('');
        const rows = token.rows.map((r) => '<tr>' + r.map((c, i) => `<td${token.align[i] ? ` class="ta-${token.align[i]}"` : ''}>${this.parser.parseInline(c.tokens)}</td>`).join('') + '</tr>').join('\n');
        const label = plain(token.header.map((c) => c.text).join(', ')).slice(0, 80);
        const noHead = token.header.every((c) => !c.text.trim());
        return `<div class="doc-table" role="region" tabindex="0" aria-label="Table${label.replace(/[ ,]/g, '') ? ': ' + esc(label) : ''}"><table>${noHead ? '' : `<thead><tr>${head}</tr></thead>`}<tbody>${rows}</tbody></table></div>\n`;
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const r = resolveHref(href);
        const t = title ? ` title="${esc(title)}"` : '';
        if (r.kind === 'internal') { ctx.links.push(r.href); return `<a href="${esc(r.href)}"${t}>${inner}</a>`; }
        if (r.kind === 'external') return `<a href="${esc(r.href)}"${t} rel="noopener noreferrer" target="_blank" class="doc-ext">${inner}<span class="om-sr-only"> (opens in a new tab)</span></a>`;
        if (r.kind === 'repo') return `<span class="doc-repo" title="Repository file, not published in the portal: ${esc(r.path)}">${inner} <code class="doc-repo__path">${esc(r.path)}</code></span>`;
        if (r.kind === 'broken') warn(`${repoRel(ctx.page.source)}: broken link "${href}"`);
        if (r.kind === 'unsafe') warn(`${repoRel(ctx.page.source)}: unsafe link scheme dropped "${href}"`);
        return `<span class="doc-badlink">${inner}</span>`;
      },
      image({ text }) {
        // No remote images (privacy, CSP). Print the alt text.
        return `<span class="doc-img-alt">[image: ${esc(text)}]</span>`;
      },
    },
  });
  return marked;
}

// ------------------------------------------------------------------ render all pages
rmSync(GEN, { recursive: true, force: true });
mkdirSync(resolve(GEN, 'pages'), { recursive: true });
rmSync(RAW, { recursive: true, force: true });
mkdirSync(RAW, { recursive: true });

const keyOf = (route) => (route === '/' ? 'home' : route.slice(1).replace(/\//g, '__'));
const search = [];
const out = [];

for (const p of pages) {
  let md = p.body;
  if (p.kind === 'openapi') {
    const spec = JSON.parse(readFileSync(p.source, 'utf8'));
    md = openapiMarkdown(spec);
    p.title = 'API endpoint reference';
    p.summary = (spec.info?.summary ?? '').slice(0, 220);
  }
  // The page header prints the title, so the first H1 of the body is not repeated.
  const h1 = /^#\s+(.+)$/m.exec(md);
  if (h1) {
    if (p.kind !== 'repo' && p.kind !== 'openapi' && plain(h1[1]) !== p.title) warn(`${repoRel(p.source)}: H1 "${h1[1]}" differs from title "${p.title}"`);
    md = md.replace(h1[0], '');
  }
  // Fence balance check for :::details.
  const opens = (md.match(/^:::details/gm) ?? []).length;
  const closes = (md.match(/^:::\s*$/gm) ?? []).length;
  if (opens !== closes) warn(`${repoRel(p.source)}: unbalanced :::details fences (${opens} open, ${closes} close)`);

  const ctx = { page: p, headings: [], ids: new Set(), links: [] };
  const html = makeRenderer(ctx).parse(md);
  if (/<(script|iframe|style|object|embed|form|img)\b|<[^>]+\son[a-z]+=|(href|src)="\s*(javascript|data|vbscript):/i.test(html)) throw new Error(`sanitizer check failed for ${p.route}`);
  if (/^:::/m.test(html)) warn(`${repoRel(p.source)}: a ':::' fence was not consumed (printed literally)`);

  // Section-level search records.
  const lines = md.split('\n');
  let cur = { heading: null, id: null, text: [] };
  const secs = [cur];
  let inFence = false;
  let hi = 0;
  for (const line of lines) {
    if (/^```/.test(line)) inFence = !inFence;
    const hm = !inFence && /^(#{2,3})\s+(.+)$/.exec(line);
    if (hm) {
      const h = ctx.headings[hi++];
      cur = { heading: h?.text ?? plain(hm[2]), id: h?.id ?? null, text: [] };
      secs.push(cur);
    } else cur.text.push(line);
  }
  for (const s of secs) {
    const text = plain(s.text.join('\n'));
    if (!text && !s.heading) continue;
    search.push({ r: p.route, t: p.title, h: s.heading, a: s.id, x: text.slice(0, 4000) });
  }

  const sourceRel = repoRel(p.source);
  const rawPath = '/raw/' + sourceRel;
  mkdirSync(dirname(resolve(RAW, sourceRel)), { recursive: true });
  cpSync(p.source, resolve(RAW, sourceRel));

  out.push({
    route: p.route, key: keyOf(p.route), title: p.title, summary: p.summary, status: p.status, section: p.section,
    group: p.group, kind: p.kind, source: sourceRel, raw: rawPath, updated: mtimeOf(p.source), headings: ctx.headings,
  });
  writeFileSync(resolve(GEN, 'pages', keyOf(p.route) + '.json'), JSON.stringify({ html }));
}

// Copy index.json too (it is the nav source of truth).
mkdirSync(resolve(RAW, 'apps/docs/content'), { recursive: true });
cpSync(resolve(CONTENT, 'index.json'), resolve(RAW, 'apps/docs/content/index.json'));

// ------------------------------------------------------------------ nav + prev/next
const SECTIONS = [
  { id: 'user', title: 'User guide' },
  { id: 'developers', title: 'Developers' },
  { id: 'legal', title: 'Legal' },
  { id: 'status', title: 'Status' },
];
const ordered = SECTIONS.flatMap((s) => {
  const inSec = out.filter((p) => p.section === s.id);
  const groups = [null, ...new Set(inSec.map((p) => p.group).filter(Boolean))];
  return groups.flatMap((g) => inSec.filter((p) => p.group === g));
});
ordered.forEach((p, i) => {
  p.prev = i > 0 ? ordered[i - 1].route : null;
  p.next = i < ordered.length - 1 ? ordered[i + 1].route : null;
});
const nav = SECTIONS.map((s) => {
  const inSec = ordered.filter((p) => p.section === s.id);
  const groups = [...new Set(inSec.map((p) => p.group ?? ''))];
  return { ...s, groups: groups.map((g) => ({ title: g || null, routes: inSec.filter((p) => (p.group ?? '') === g).map((p) => p.route) })) };
});

const manifest = {
  generated: new Date().toISOString(),
  statuses: STATUSES,
  nav,
  pages: Object.fromEntries(ordered.map((p) => [p.route, p])),
};
writeFileSync(resolve(GEN, 'manifest.json'), JSON.stringify(manifest, null, 1));
writeFileSync(resolve(GEN, 'search.json'), JSON.stringify(search));
writeFileSync(resolve(GEN, 'problems.json'), JSON.stringify(problems, null, 1));

console.log(`docs content: ${ordered.length} pages (${out.filter((p) => p.kind !== 'repo' && p.kind !== 'openapi').length} content, ${out.filter((p) => p.kind === 'repo').length} repo docs, ${out.filter((p) => p.kind === 'openapi').length} API), ${search.length} search records`);
if (problems.length) {
  console.log(`content notes (${problems.length}):`);
  for (const m of problems) console.log('  - ' + m);
}
