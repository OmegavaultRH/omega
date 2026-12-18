/**
 * Vite plugin: ship the verified logos with an app, on the app's own origin (CSP `img-src 'self'`).
 * Dev server: serves /token-logos/<file> from packages/tokens/logos. Build: emits token-logos/<file> into the output.
 * Only the files listed in the manifest are served or emitted (content-addressed names, sha256 checked by tests).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { logoFiles, TOKEN_LOGO_BASE } from './list.ts';

export const LOGO_DIR = fileURLToPath(new URL('../logos/', import.meta.url));

export function tokenLogosPlugin(opts: { base?: string } = {}): Plugin {
  const base = (opts.base ?? TOKEN_LOGO_BASE).replace(/\/?$/, '/');
  const files = new Set(logoFiles());
  return {
    name: 'omega-token-logos',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0]!;
        if (!path.startsWith(base)) return next();
        const f = path.slice(base.length);
        if (!files.has(f)) return next();
        res.setHeader('content-type', 'image/png');
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
        res.setHeader('x-content-type-options', 'nosniff');
        res.end(readFileSync(LOGO_DIR + f));
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0]!;
        if (!path.startsWith(base) || !files.has(path.slice(base.length))) return next();
        res.setHeader('content-type', 'image/png');
        res.end(readFileSync(LOGO_DIR + path.slice(base.length)));
      });
    },
    generateBundle() {
      for (const f of files) this.emitFile({ type: 'asset', fileName: `${base.replace(/^\//, '')}${f}`, source: readFileSync(LOGO_DIR + f) });
    },
  };
}
