import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { tokenLogosPlugin } from '@omega/tokens/vite';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { apiOriginFor, buildCsp, ceremonyOrigins, privacyServiceOrigins } from './csp.config.ts';

/** CSP meta tag for built pages only (the dev server injects an inline React refresh preamble). See csp.config.ts. */
function csp(mode: string, apiOrigin?: string, walletConnect = false, ceremony: readonly string[] = []): Plugin {
  return {
    name: 'omega-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${buildCsp(mode, apiOrigin, { walletConnect, ceremony })}" />`);
    },
  };
}

/** Production builds never ship the local devnet manifest (public/devnet.json is written by e2e/devnet.mjs and holds
 *  local-only URLs and a throwaway relayer token). E2E writes its own copy into its output directory after building. */
function dropDevnetManifest(mode: string): Plugin {
  let outDir = 'dist';
  return {
    name: 'omega-drop-devnet-manifest',
    apply: 'build',
    configResolved(c) { outDir = resolve(c.root, c.build.outDir); },
    closeBundle() { if (mode === 'production') rmSync(join(outDir, 'devnet.json'), { force: true }); },
  };
}

/**
 * E2E only (`vite build --mode forkdeployed`): the app is built as it will be the moment the contracts are deployed,
 * with `packages/chain/src/deployments.4663.ts` (and/or `deployments.8453.ts`) replaced by a file generated from a
 * deployment on a LOCAL anvil fork (apps/web/e2e/omega-exec.mjs, base-swap-fork.mjs). Never available in a production build.
 */
function forkDeployments(mode: string) {
  if (mode !== 'forkdeployed') return undefined;
  const file = process.env.OMEGA_E2E_DEPLOYMENTS_4663;
  // Base (8453): a deployment of DeployOmegaBase on a LOCAL anvil fork of Base (apps/web/e2e/base-swap-fork.mjs).
  const base = process.env.OMEGA_E2E_DEPLOYMENTS_8453;
  if (!file && !base) throw new Error('--mode forkdeployed needs OMEGA_E2E_DEPLOYMENTS_4663 or OMEGA_E2E_DEPLOYMENTS_8453 (a generated deployments file)');
  // Optional: the add-on flags generated next to it (gen-deployments.mjs --addons-out), so products that need an add-on
  // say Live in this build exactly as they will after the real regeneration.
  const addons = process.env.OMEGA_E2E_ADDONS_4663;
  return {
    alias: [
      ...(file ? [{ find: /^\.\/deployments\.4663\.ts$/, replacement: resolve(file) }] : []),
      ...(base ? [{ find: /^\.\/deployments\.8453\.ts$/, replacement: resolve(base) }] : []),
      ...(addons ? [{ find: /^\.\/addons\.4663\.ts$/, replacement: resolve(addons) }] : []),
    ],
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), 'VITE_');
  const forkResolve = forkDeployments(mode);
  return {
    ...(forkResolve ? { resolve: forkResolve } : {}),
    // tokenLogosPlugin: verified token logos served from this origin (/token-logos/…), so CSP img-src stays 'self' data:.
    plugins: [react(), tokenLogosPlugin(), dropDevnetManifest(mode), csp(mode, apiOriginFor(mode, env), /^[0-9a-f]{32}$/i.test((env.VITE_REOWN_PROJECT_ID ?? '').trim()), [...ceremonyOrigins(mode, env.VITE_CEREMONY_ORIGINS), ...privacyServiceOrigins(mode, env)])],
    server: { port: 3200, strictPort: true, fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] } },
    preview: { port: 3200, strictPort: true },
    // /ceremony reads the same filtered list the CSP uses (csp.config.ts ceremonyOrigins).
    define: { 'import.meta.env.VITE_CEREMONY_ORIGINS': JSON.stringify(ceremonyOrigins(mode, env.VITE_CEREMONY_ORIGINS).join(',')) },
    worker: { format: 'es' },
    build: {
      target: 'es2022',
      sourcemap: false,
      reportCompressedSize: true,
      chunkSizeWarningLimit: 900,
    },
  };
});
