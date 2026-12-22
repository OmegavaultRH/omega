#!/usr/bin/env node
/**
 * Extension build (no crxjs). Three Vite builds + manifest + deterministic zip:
 *   1. pages (popup, sidepanel, dashboard, onboarding) + background.js (ES module service worker)
 *   2. content.js  — ISOLATED-world relay, IIFE (content scripts cannot be modules)
 *   3. inpage.js   — MAIN-world EIP-6963 "review only" announcer, IIFE
 * Verified token logos are emitted into token-logos/ by @omega/tokens' tokenLogosPlugin (pages build).
 * Flags: --dev (allows the localhost handoff origin; OMEGA_WEB_APP_URL overrides it; OMEGA_API_URL = local Omega API), --no-zip,
 *        --browser chromium|firefox (default chromium; OMEGA_BROWSER works too).
 *
 * Firefox flavour (`--browser firefox`, output dist-firefox/ and omega-extension-firefox-<version>.zip):
 *  - background.scripts (event page, ES module) instead of background.service_worker;
 *  - sidebar_action instead of side_panel (no `sidePanel` permission);
 *  - browser_specific_settings.gecko (fixed add-on id, strict_min_version, data_collection_permissions: see GECKO_DATA);
 *  - no externally_connectable (Firefox does not support it): the web-app handoff ("sign with my other wallet") is
 *    hidden with a plain message; the built-in wallet, WalletConnect and site approvals are unchanged.
 * The Chromium output is not affected by any of this: its manifest, define and targets are exactly as before.
 */
import { build, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipDir } from './zip.mjs';
import { assertReleaseManifest } from './manifest-check.mjs';
import { baseRpcOverride, extensionPagesCsp, EXTENSION_NEXT_RPCS } from '../src/shared/csp.ts';
import { tokenLogosPlugin } from '@omega/tokens/vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dev = process.argv.includes('--dev');
const browserArg = process.argv.includes('--browser') ? process.argv[process.argv.indexOf('--browser') + 1] : (process.env.OMEGA_BROWSER ?? 'chromium');
if (browserArg !== 'chromium' && browserArg !== 'firefox') throw new Error(`--browser must be chromium or firefox (got ${browserArg})`);
const firefox = browserArg === 'firefox';
/** Firefox add-on id: permanent once signed on addons.mozilla.org (updates and storage are keyed on it). */
const GECKO_ID = 'omega@omegavault.tech';
/**
 * Firefox data consent (manifest data_collection_permissions). Firefox's categories count data handled outside the
 * add-on, including by third parties, and name "transactions" under financialAndPaymentInfo. The wallet sends the
 * transactions the user approves (and the public reads for the address they watch) to public blockchain RPCs, and
 * bridge quotes to Across / Relay, so that category is declared. Nothing else leaves the device: no personal data,
 * no browsing or website data, no analytics (the store listing explains each host).
 */
const GECKO_DATA = { required: ['financialAndPaymentInfo'] };
/** Firefox 140 (ESR): MAIN-world registerContentScripts, storage.session, optional_host_permissions, data_collection_permissions. */
const GECKO_MIN = '140.0';
const dist = process.env.OMEGA_EXT_DIST ? resolve(root, process.env.OMEGA_EXT_DIST) : join(root, firefox ? 'dist-firefox' : 'dist');
// E2E flavour (dev only): Playwright cannot click the browser's own permission bubble, so the test build pre-grants
// host access to http://127.0.0.1 and `scripting`. Release builds never contain this (asserted in e2e/manifest check).
const e2e = dev && process.env.OMEGA_E2E === '1';
// Production web app: https://app.omegavault.tech (infra/domains.md). OMEGA_WEB_APP_URL overrides either flavour.
const webAppUrl = process.env.OMEGA_WEB_APP_URL ?? (dev ? 'http://localhost:5173' : 'https://app.omegavault.tech');
// Firefox has no externally_connectable, so the web app cannot reach the extension: no handoff origins (the UI then
// hides "sign on the website"). webAppUrl stays, for plain links that open the website (swap, privacy).
const handoffOrigins = webAppUrl && !firefox ? [new URL(webAppUrl).origin] : [];
// Dev only: a local anvil (chain 31337) the built-in wallet may sign for. Release builds never carry it.
const devRpcUrl = dev ? (process.env.OMEGA_DEV_RPC ?? 'http://127.0.0.1:8545') : undefined;
// Dev only: a local Omega API for creator token pictures (the e2e harness serves one). Release builds always use
// https://api.omegavault.tech (src/ui/lib/tokenCall.ts OMEGA_API_BASE, in connect-src through src/shared/csp.ts).
const apiUrl = dev && process.env.OMEGA_API_URL ? new URL(process.env.OMEGA_API_URL).origin : undefined;
// WalletConnect v2 (wallet side, src/background/wc.ts) is built in only when a project id (cloud.reown.com, 32 hex) is
// supplied: VITE_WALLETCONNECT_PROJECT_ID or OMEGA_WC_PROJECT_ID, from the environment or apps/extension/.env*. Without
// one the SDK is swapped for a stub (no WalletConnect code, no relay in the CSP) and the UI shows "Coming soon".
const fileEnv = loadEnv(dev ? 'development' : 'production', root, ['VITE_WALLETCONNECT_', 'OMEGA_WC_', 'OMEGA_EXT_BASE_', 'VITE_OMEGA_BASE_']);
const wcRaw = (process.env.VITE_WALLETCONNECT_PROJECT_ID ?? process.env.OMEGA_WC_PROJECT_ID ?? fileEnv.VITE_WALLETCONNECT_PROJECT_ID ?? fileEnv.OMEGA_WC_PROJECT_ID ?? '').trim();
if (wcRaw && !/^[0-9a-f]{32}$/.test(wcRaw)) console.warn('[omega/extension] WalletConnect project id ignored: expected 32 lower-case hex characters');
const wcProjectId = /^[0-9a-f]{32}$/.test(wcRaw) ? wcRaw : undefined;
// Dev only: a local relay (the e2e harness runs one). Release builds always use the SDK's default relay.
const wcRelayUrl = dev && wcProjectId && process.env.OMEGA_WC_RELAY_URL ? process.env.OMEGA_WC_RELAY_URL : undefined;
// Privacy pools: the extension proves on this device with the proving keys the web app publishes
// (apps/web/public/privacy/keys/, served at <webAppUrl>/privacy/keys/). The manifest's sha256 is pinned here, at build
// time, from the same files the web app ships; every key file is then checked against that manifest. Release builds
// use the production relayer (also the ASP); OMEGA_PRIVACY_RELAYER_URL overrides it in dev builds only.
const keysManifest = join(root, '../web/public/privacy/keys/manifest.json');
const privacyKeysPin = existsSync(keysManifest) ? createHash('sha256').update(readFileSync(keysManifest)).digest('hex') : '';
const privacyRelayerUrl = (dev && process.env.OMEGA_PRIVACY_RELAYER_URL) || 'https://relay.omegavault.tech';
// Base (8453): an optional dedicated RPC provider URL (its key is in the path), the same variable the web app reads
// (VITE_OMEGA_BASE_RPC_URL) or OMEGA_EXT_BASE_RPC_URL, from the environment or apps/extension/.env* (never committed).
// Kept only when it is https on an allowed provider host (src/shared/csp.ts); otherwise Base uses the public RPC.
const baseRaw = (process.env.OMEGA_EXT_BASE_RPC_URL ?? process.env.VITE_OMEGA_BASE_RPC_URL ?? fileEnv.OMEGA_EXT_BASE_RPC_URL ?? fileEnv.VITE_OMEGA_BASE_RPC_URL ?? '').trim();
const baseRpcUrl = baseRpcOverride(baseRaw);
if (baseRaw && !baseRpcUrl) console.warn('[omega/extension] Base RPC URL ignored: it must be https on an allowed provider host (src/shared/csp.ts)');
const privacy = { keysPin: privacyKeysPin, keysBase: `${webAppUrl}/privacy/keys/`, relayerUrl: privacyRelayerUrl };
const BUILD = { flavour: dev ? 'dev' : 'prod', handoffOrigins, ...(wcProjectId ? { wcProjectId } : {}), ...(wcRelayUrl ? { wcRelayUrl } : {}), ...(webAppUrl ? { webAppUrl } : {}), ...(devRpcUrl ? { devRpcUrl } : {}), ...(apiUrl ? { apiUrl } : {}), ...(baseRpcUrl ? { baseRpcUrl } : {}), privacy, ...(e2e ? { e2e: true } : {}), builtAt: process.env.SOURCE_DATE_EPOCH ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString() : 'unset', commit: process.env.OMEGA_COMMIT ?? 'local' };
// __OMEGA_BROWSER__ is a plain string so the minifier drops the other browser's branches (src/ui/lib/compat.ts).
const define = { __OMEGA_BUILD__: JSON.stringify(BUILD), __OMEGA_BROWSER__: JSON.stringify(firefox ? 'firefox' : 'chromium'), 'process.env.NODE_ENV': JSON.stringify('production'), ...(wcProjectId ? { global: 'globalThis' } : {}) };
/** Without a project id, the WalletConnect SDK module is replaced by a stub (nothing of it is bundled). */
const wcSwap = {
  name: 'omega-wc-swap',
  enforce: 'pre',
  async resolveId(source, importer) {
    if (wcProjectId || !importer || !/(^|\/)wcClient\.ts$/.test(source)) return null;
    return join(root, 'src/background/wcClient.off.ts');
  },
};

const t0 = performance.now();
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const target = firefox ? 'firefox140' : 'chrome116';
const common = { root, configFile: false, logLevel: 'warn', define, resolve: { conditions: ['browser', 'module', 'import', 'default'] } };

// Verified token logos (packages/tokens/logos) are emitted as token-logos/<sha-prefix>.png: same origin, no remote images.
await build({
  ...common,
  plugins: [wcSwap, react(), tokenLogosPlugin()],
  base: '',
  // The privacy prover (src/ui/privacy/prover.worker.ts) is a module worker emitted next to the pages.
  worker: { format: 'es' },
  build: {
    outDir: dist,
    emptyOutDir: false,
    target,
    modulePreload: { polyfill: false },
    sourcemap: false,
    minify: true,
    cssCodeSplit: true,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        popup: join(root, 'popup.html'),
        sidepanel: join(root, 'sidepanel.html'),
        dashboard: join(root, 'dashboard.html'),
        onboarding: join(root, 'onboarding.html'),
        background: join(root, 'src/background/index.ts'),
      },
      output: {
        entryFileNames: (c) => (c.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js'),
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});

for (const [name, entry] of [['content', 'src/content/content.ts'], ['inpage', 'src/content/inpage.ts']]) {
  await build({
    ...common,
    build: {
      outDir: dist,
      emptyOutDir: false,
      target,
      minify: true,
      lib: { entry: join(root, entry), formats: ['iife'], name: `omega_${name}`, fileName: () => `${name}.js` },
    },
  });
}

if (existsSync(join(root, 'public'))) cpSync(join(root, 'public'), dist, { recursive: true });
// The prover runs the curve single-threaded (src/ui/privacy/prover.worker.ts), so no helper-thread script ships.
mkdirSync(join(dist, 'privacy'), { recursive: true });
// The proving-key list itself ships inside the extension (the same bytes as the pin above), so the pools show without
// any network request to the web app; only the key files are downloaded, when a proof is made.
if (privacyKeysPin) cpSync(keysManifest, join(dist, 'privacy/keys-manifest.json'));
// The circuit programs (witness-calculator .wasm) ship inside the package too (src/ui/privacy/circuits.ts): the prover
// reads them from here, so the extension never runs code it downloaded. Only the proving and verification keys (data)
// are downloaded. Each copied file must match the sha256 in the pinned key list.
if (privacyKeysPin) {
  const km = JSON.parse(readFileSync(keysManifest, 'utf8'));
  mkdirSync(join(dist, 'privacy/circuits'), { recursive: true });
  for (const [id, c] of Object.entries(km.circuits)) {
    const src = join(dirname(keysManifest), c.wasm.file);
    if (!existsSync(src)) throw new Error(`privacy circuit ${id}: ${c.wasm.file} missing next to the key list`);
    const bytes = readFileSync(src);
    if (createHash('sha256').update(bytes).digest('hex') !== c.wasm.sha256) throw new Error(`privacy circuit ${id}: ${c.wasm.file} does not match the pinned sha256`);
    writeFileSync(join(dist, 'privacy/circuits', c.wasm.file), bytes);
  }
}

// connect-src hosts (RPCs and keyless partner bridge APIs) are listed in src/shared/csp.ts, which has a unit test.
// The next networks' RPCs: dev / e2e builds always; release builds once the network's deployment record exists.
const nextRpcs = Object.entries(EXTENSION_NEXT_RPCS).filter(([id]) => dev || existsSync(join(root, '../..', 'contracts/deployments', id, 'omega.json'))).map(([, u]) => u);
const csp = extensionPagesCsp([...(devRpcUrl ? [new URL(devRpcUrl).origin] : []), ...(apiUrl && !(devRpcUrl && new URL(devRpcUrl).origin === apiUrl) ? [apiUrl] : []), ...(wcRelayUrl ? [new URL(wcRelayUrl).origin.replace(/^http/, 'ws')] : []), ...(dev ? [new URL(webAppUrl).origin, new URL(privacyRelayerUrl).origin].filter((o) => !o.startsWith('https://')) : [])], { walletConnect: !!wcProjectId, privacy: true, nextRpcs });
const icons = { 16: 'icons/omega-16.png', 32: 'icons/omega-32.png', 48: 'icons/omega-48.png', 128: 'icons/omega-128.png' };
const description = 'Omega: checked wallet, transaction review and proof for Robinhood Chain.';
const manifest = firefox
  ? {
      manifest_version: 3,
      name: 'OMEGA',
      short_name: 'OMEGA',
      version: pkg.version,
      description,
      browser_specific_settings: { gecko: { id: GECKO_ID, strict_min_version: GECKO_MIN, data_collection_permissions: GECKO_DATA } },
      icons,
      action: { default_title: 'OMEGA', default_popup: 'popup.html', default_icon: { 16: 'icons/omega-16.png', 32: 'icons/omega-32.png' } },
      sidebar_action: { default_title: 'OMEGA', default_panel: 'sidepanel.html', default_icon: { 16: 'icons/omega-16.png', 32: 'icons/omega-32.png' }, open_at_install: false },
      // Event page (Firefox MV3 has no extension service workers). Same bundle: an ES module that keeps nothing in memory.
      background: { scripts: ['background.js'], type: 'module' },
      // No pre-granted e2e permissions here: Firefox refuses permissions.request for a permission that is not optional,
      // and does not grant MV3 host_permissions to a temporary add-on. The Firefox e2e clicks Allow in Firefox's own
      // prompt instead, so it runs the release permission flow.
      permissions: ['storage', 'alarms'],
      optional_permissions: ['scripting'],
      optional_host_permissions: ['https://*/*', ...(dev ? ['http://localhost/*', 'http://127.0.0.1/*'] : [])],
      content_security_policy: { extension_pages: csp },
      commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+O' }, description: 'Open OMEGA' } },
    }
  : {
      manifest_version: 3,
      name: 'OMEGA',
      short_name: 'OMEGA',
      version: pkg.version,
      version_name: dev ? `${pkg.version} dev` : pkg.version,
      description,
      minimum_chrome_version: '116',
      icons,
      action: { default_title: 'OMEGA', default_popup: 'popup.html', default_icon: { 16: 'icons/omega-16.png', 32: 'icons/omega-32.png' } },
      side_panel: { default_path: 'sidepanel.html' },
      background: { service_worker: 'background.js', type: 'module' },
      permissions: ['storage', 'sidePanel', 'alarms', ...(e2e ? ['scripting'] : [])],
      ...(e2e ? { host_permissions: ['http://127.0.0.1/*'] } : { optional_permissions: ['scripting'] }),
      optional_host_permissions: ['https://*/*', ...(dev ? ['http://localhost/*', 'http://127.0.0.1/*'] : [])],
      content_security_policy: { extension_pages: csp },
      ...(handoffOrigins.length ? { externally_connectable: { matches: handoffOrigins.map((o) => `${o}/*`), ids: [] } } : {}),
      commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+O' }, description: 'Open OMEGA' } },
    };
writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// Report + integrity list.
function walk(d) {
  return readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
}
const files = walk(dist).sort();
const sums = files.map((f) => `${createHash('sha256').update(readFileSync(f)).digest('hex')}  ${f.slice(dist.length + 1)}`);
const total = files.reduce((a, f) => a + statSync(f).size, 0);
let zipInfo = null;
if (!process.argv.includes('--no-zip')) {
  const zipName = `omega-extension-${firefox ? 'firefox-' : ''}${pkg.version}${e2e ? '-e2e' : dev ? '-dev' : ''}.zip`;
  // A release-named zip must never carry a dev manifest (dev version_name, localhost / 127.0.0.1 access).
  if (!e2e && !dev) assertReleaseManifest(manifest, `write ${zipName}`);
  zipInfo = { name: zipName, ...zipDir(dist, join(root, zipName)) };
  writeFileSync(join(root, `${zipName}.sha256`), `${createHash('sha256').update(readFileSync(join(root, zipName))).digest('hex')}  ${zipName}\n`);
}
writeFileSync(`${dist}.SHA256SUMS`, sums.join('\n') + '\n');
console.log(`[omega/extension] ${firefox ? 'firefox ' : ''}${e2e ? 'e2e' : BUILD.flavour} build${wcProjectId ? ' + WalletConnect' : ''}: ${files.length} files, ${(total / 1024).toFixed(1)} KiB in ${Math.round(performance.now() - t0)} ms${zipInfo ? `; ${zipInfo.name} ${(zipInfo.bytes / 1024).toFixed(1)} KiB` : ''}`);
