import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: here,
  base: './',
  plugins: [
    react(),
    {
      // The built gallery runs under the same strict CSP as the extension popup (no inline <style>, no eval).
      name: 'omega-csp',
      apply: 'build',
      transformIndexHtml: (html) =>
        html.replace(
          '<meta charset="utf-8" />',
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'" />`,
        ),
    },
  ],
  server: { port: 5199, strictPort: false, fs: { allow: [fileURLToPath(new URL('../../..', import.meta.url))] } },
  preview: { port: 5198 },
  build: { outDir: fileURLToPath(new URL('./dist', import.meta.url)), emptyOutDir: true, assetsInlineLimit: 0 },
});
