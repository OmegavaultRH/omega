import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES } from '../../packages/domain/src/maturity.ts';
import { buildRouteMeta, type RouteMeta } from './src/content/meta.ts';
import { tokenLogosPlugin } from '@omega/tokens/vite';

const here = dirname(fileURLToPath(import.meta.url));
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Writes one HTML file per route with its own title/description/OG/Twitter/canonical, plus sitemap.xml and robots.txt. */
function seo(siteUrl: string): Plugin {
  const base = siteUrl.replace(/\/$/, '');
  const routes: RouteMeta[] = buildRouteMeta(FEATURES);
  const headFor = (r: RouteMeta) => {
    const url = base + (r.path === '/' ? '/' : r.path);
    return [
      `<title>${esc(r.title)}</title>`,
      `<meta name="description" content="${esc(r.description)}">`,
      `<link rel="canonical" href="${url}">`,
      `<meta property="og:type" content="website">`,
      `<meta property="og:site_name" content="OMEGA">`,
      `<meta property="og:title" content="${esc(r.title)}">`,
      `<meta property="og:description" content="${esc(r.description)}">`,
      `<meta property="og:url" content="${url}">`,
      `<meta property="og:image" content="${base}${r.ogImage}">`,
      `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">`,
      `<meta property="og:image:alt" content="The OMEGA mark inside a round glass vault, on a dark field.">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:title" content="${esc(r.title)}">`,
      `<meta name="twitter:description" content="${esc(r.description)}">`,
      `<meta name="twitter:image" content="${base}${r.ogImage}">`,
    ].join('\n    ');
  };
  return {
    name: 'omega-seo',
    transformIndexHtml: { order: 'post', handler: (html) => html.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, `<!--seo-->\n    ${headFor(routes[0]!)}\n    <!--/seo-->`) },
    // Preview behaves like a clean-URL host: /lab serves dist/lab/index.html (with its own meta).
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        const u = req.url ?? '/';
        const [p, q] = u.split('?');
        if (p && p !== '/' && !p.includes('.') && existsSync(resolve(here, 'dist', '.' + p.replace(/\/$/, ''), 'index.html'))) req.url = p.replace(/\/$/, '') + '/index.html' + (q ? '?' + q : '');
        next();
      });
    },
    writeBundle(opts) {
      const out = opts.dir ?? resolve(here, 'dist');
      const shell = readFileSync(resolve(out, 'index.html'), 'utf8');
      for (const r of routes) {
        if (r.path === '/') continue;
        const html = shell.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, `<!--seo-->\n    ${headFor(r)}\n    <!--/seo-->`);
        const dir = resolve(out, '.' + r.path);
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'index.html'), html);
      }
      writeFileSync(resolve(out, '404.html'), shell.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, '<title>Not found | OMEGA</title><meta name="robots" content="noindex">'));
      const today = new Date().toISOString().slice(0, 10);
      const urls = routes.map((r) => `  <url><loc>${base}${r.path === '/' ? '/' : r.path}</loc><lastmod>${today}</lastmod>${r.priority ? `<priority>${r.priority}</priority>` : ''}</url>`).join('\n');
      writeFileSync(resolve(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
      writeFileSync(resolve(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`);
    },
  };
}

/**
 * Content-Security-Policy meta for the static site (MKT-02, redteam-apps-2026-12): scripts only from this origin, no
 * eval, no plugins, no <base> rewrite, and network reads only to this origin and the transparency API. The host adds
 * frame-ancestors and the other response headers (infra/vercel/omega/vercel.json).
 */
export function marketingCsp(mode: string, apiUrl: string | undefined): string {
  const connect = ["'self'"];
  try {
    const u = new URL(apiUrl ?? '');
    if (u.protocol === 'https:' || (mode !== 'production' && /^(127\.0\.0\.1|localhost)$/.test(u.hostname))) connect.push(u.origin);
  } catch {
    /* no API configured */
  }
  if (mode !== 'production') connect.push('http://127.0.0.1:3500', 'http://localhost:3500');
  return ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", `connect-src ${[...new Set(connect)].join(' ')}`, "worker-src 'self'", "base-uri 'none'", "form-action 'none'", "object-src 'none'"].join('; ');
}

function csp(policy: string): Plugin {
  return { name: 'omega-csp', transformIndexHtml: (html) => html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n    <meta http-equiv="Content-Security-Policy" content="${policy}">`) };
}

export default defineConfig(({ mode }) => {
  const site = process.env.VITE_SITE_URL ?? 'https://omegavault.tech';
  return {
    plugins: [react(), tokenLogosPlugin(), csp(marketingCsp(mode, process.env.VITE_API_URL ?? 'http://127.0.0.1:3500/v1')), seo(site)],
    server: { port: 3100, strictPort: true, fs: { allow: [resolve(here, '../..')] } },
    preview: { port: 3100, strictPort: true },
    build: { target: 'es2022', sourcemap: mode !== 'production' ? false : false, cssCodeSplit: true },
  };
});
