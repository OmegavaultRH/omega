import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface PageMeta { route: string; key: string; title: string; summary: string; status: string | null; section: string; updated: string }
interface Manifest { nav: { id: string; title: string; groups: { title: string | null; routes: string[] }[] }[]; pages: Record<string, PageMeta> }

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
const HOME_TITLE = 'OMEGA documentation';
const HOME_DESC = 'How OMEGA works, what exists today, and what does not. User guides, developer reference, legal drafts and status. In development.';

/**
 * Writes one HTML file per route with its own title, description, canonical and Open Graph tags, and a static,
 * script-free copy of the page (nav + article) inside #root so the content is readable without JavaScript and by
 * crawlers. React replaces it on load. Also writes sitemap.xml, robots.txt and 404.html.
 */
function seo(siteUrl: string): Plugin {
  const base = siteUrl.replace(/\/$/, '');
  const manifest = (): Manifest => JSON.parse(readFileSync(resolve(here, 'src/generated/manifest.json'), 'utf8'));
  const head = (title: string, desc: string, path: string, noindex = false) => {
    const url = base + path;
    return [
      `<title>${esc(title)}</title>`,
      `<meta name="description" content="${esc(desc)}">`,
      noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${url}">`,
      `<meta property="og:type" content="article">`,
      `<meta property="og:site_name" content="OMEGA documentation">`,
      `<meta property="og:title" content="${esc(title)}">`,
      `<meta property="og:description" content="${esc(desc)}">`,
      `<meta property="og:url" content="${url}">`,
      `<meta property="og:image" content="${base}/og/docs.png">`,
      `<meta property="og:image:width" content="1200">`,
      `<meta property="og:image:height" content="630">`,
      `<meta property="og:image:alt" content="The OMEGA mark inside a round glass vault, on a dark field.">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:title" content="${esc(title)}">`,
      `<meta name="twitter:description" content="${esc(desc)}">`,
      `<meta name="twitter:image" content="${base}/og/docs.png">`,
      `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    ].join('\n    ');
  };
  const staticNav = (m: Manifest) =>
    '<nav aria-label="Documentation"><ul>' +
    m.nav.map((s) => `<li>${esc(s.title)}<ul>${s.groups.flatMap((g) => g.routes).map((r) => `<li><a href="${r}">${esc(m.pages[r]!.title)}</a></li>`).join('')}</ul></li>`).join('') +
    '</ul></nav>';
  const shellFor = (m: Manifest, p: PageMeta | null) => {
    const html = p ? (JSON.parse(readFileSync(resolve(here, 'src/generated/pages', p.key + '.json'), 'utf8')) as { html: string }).html : '';
    const article = p
      ? `<main id="content"><article><h1>${esc(p.title)}</h1>${p.status ? `<p>Status: ${esc(p.status)}</p>` : ''}<p>${esc(p.summary)}</p>${html}</article></main>`
      : `<main id="content"><h1>OMEGA documentation</h1><p>${esc(HOME_DESC)}</p></main>`;
    return `<div class="static-shell"><header><a href="/">OMEGA documentation</a></header>${staticNav(m)}${article}</div>`;
  };
  return {
    name: 'omega-docs-seo',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html) => html.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, `<!--seo-->\n    ${head(HOME_TITLE, HOME_DESC, '/')}\n    <!--/seo-->`),
    },
    writeBundle(opts) {
      const out = opts.dir ?? resolve(here, 'dist');
      const m = manifest();
      const shell = readFileSync(resolve(out, 'index.html'), 'utf8');
      const fill = (headHtml: string, body: string) => shell.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, `<!--seo-->\n    ${headHtml}\n    <!--/seo-->`).replace('<!--shell-->', body);
      writeFileSync(resolve(out, 'index.html'), fill(head(HOME_TITLE, HOME_DESC, '/'), shellFor(m, null)));
      for (const p of Object.values(m.pages)) {
        const dir = resolve(out, '.' + p.route);
        mkdirSync(dir, { recursive: true });
        const desc = p.summary || `${p.title}. OMEGA documentation.`;
        writeFileSync(resolve(dir, 'index.html'), fill(head(`${p.title} · OMEGA docs`, desc, p.route), shellFor(m, p)));
      }
      writeFileSync(resolve(out, '404.html'), fill(head('Not found · OMEGA docs', 'This page does not exist.', '/404', true), ''));
      const urls = [{ route: '/', updated: new Date().toISOString() }, ...Object.values(m.pages)]
        .map((p) => `  <url><loc>${base}${p.route}</loc><lastmod>${p.updated.slice(0, 10)}</lastmod></url>`)
        .join('\n');
      writeFileSync(resolve(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
      writeFileSync(resolve(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`);
    },
  };
}

/** Preview behaves like a clean-URL static host: /user/recovery serves dist/user/recovery/index.html. */
function cleanUrls(): Plugin {
  return {
    name: 'omega-docs-clean-urls',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const u = req.url ?? '/';
        const [p, q] = u.split('?');
        if (p && p !== '/' && !p.includes('.')) {
          const f = resolve(here, 'dist', '.' + p.replace(/\/$/, ''), 'index.html');
          if (existsSync(f)) req.url = p.replace(/\/$/, '') + '/index.html' + (q ? '?' + q : '');
          else { res.statusCode = 404; res.setHeader('content-type', 'text/html'); res.end(readFileSync(resolve(here, 'dist/404.html'))); return; }
        }
        next();
      });
    },
  };
}

export default defineConfig(() => {
  const site = process.env.VITE_DOCS_URL ?? 'https://docs.omegavault.tech';
  return {
    plugins: [react(), seo(site), cleanUrls()],
    server: { port: 3600, strictPort: true, fs: { allow: [resolve(here, '../..')] } },
    preview: { port: 3600, strictPort: true },
    build: { target: 'es2022', cssCodeSplit: true, chunkSizeWarningLimit: 700 },
  };
});
