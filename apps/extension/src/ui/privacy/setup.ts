/**
 * Privacy pools in the extension: the same shared code as the web app (@omega/privacy), wired to the extension.
 *  - Proving runs on this device in a module worker shipped with the extension (prover.worker.ts). The proving keys are
 *    the ones the Omega web app publishes; the manifest's sha256 is pinned at build time (scripts/build.mjs) and every
 *    key file is checked against it, so the server that serves them is not trusted. The circuit wasm ships inside the
 *    extension (circuits.ts); only the proving and verification keys, which are data, are downloaded.
 *  - Relayer and ASP: the Omega relayer (also the approved-set service).
 *  - The extension needs host access to those two origins (the browser otherwise applies CORS to extension pages);
 *    `ensureServiceAccess` asks for exactly them, from a click, the first time a private action needs them.
 */
import { loadLivePrivacy, loadProvingKeys, proveInWorker, ragequitInput, remoteKeysBase, setPrivacyRuntime, shieldedNetwork, type ShieldedNetwork } from '@omega/privacy';
import { rc } from '../lib/chain.ts';

export interface PrivacyBuild {
  keysPin: string;
  keysBase: string;
  relayerUrl: string;
}

export function privacyBuild(): PrivacyBuild | null {
  const b = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__.privacy : undefined;
  if (!b || !/^[0-9a-f]{64}$/.test(b.keysPin)) return null;
  const base = remoteKeysBase(b.keysBase);
  return base ? { keysPin: b.keysPin, keysBase: base, relayerUrl: b.relayerUrl.replace(/\/+$/, '') } : null;
}

let installed = false;
/** Start-up: the extension's proving worker. Analysis uses the shared analyzer (no address book in the worker). */
export function installPrivacyRuntime(): void {
  if (installed) return;
  installed = true;
  setPrivacyRuntime({ proverWorker: () => new Worker(new URL('./prover.worker.ts', import.meta.url), { type: 'module', name: 'privacy-prover' }) });
  installProveSelfTest();
}

/**
 * E2E builds only (never in a release: `e2e` is set only with --dev and OMEGA_E2E=1): a proof made exactly as a private
 * action makes it (pinned key list, key files downloaded and hash-checked, the prover worker, the proof verified against
 * the pinned verification key), with a made-up note, so a real browser can check proving without a chain.
 */
export function installProveSelfTest(): void {
  if (typeof __OMEGA_BUILD__ === 'undefined' || !__OMEGA_BUILD__.e2e) return;
  (globalThis as { __omegaProveSelfTest?: () => Promise<unknown> }).__omegaProveSelfTest = async () => {
    installPrivacyRuntime();
    const b = privacyBuild();
    if (!b) throw new Error('no proving keys pinned in this build');
    const keys = await loadProvingKeys({ chainId: 4663, pin: b.keysPin, base: b.keysBase, production: true, fetchFn: bundledManifestFetch(b) });
    const steps: string[] = [];
    const r = await proveInWorker(keys, 'ragequit_main', ragequitInput({ circuit: 'ragequit_main', value: '10000000000000000', label: '123456789', context: '42', nullifier: '987654321', secret: '192837465' }), (s) => steps.push(s));
    return { ms: r.ms, steps, publicSignals: r.publicSignals.length };
  };
}

/** Origins (as host-permission patterns) a private action talks to: the proving keys and the relayer. */
export function serviceOrigins(b: PrivacyBuild): string[] {
  return [...new Set([new URL(b.keysBase).origin, new URL(b.relayerUrl).origin])].map((o) => `${o}/*`);
}

export async function hasServiceAccess(b: PrivacyBuild): Promise<boolean> {
  try {
    return !!(await chrome.permissions.contains({ origins: serviceOrigins(b) }));
  } catch {
    return false;
  }
}

/** Must run inside a click handler (the browser shows its own prompt). */
export async function ensureServiceAccess(b: PrivacyBuild): Promise<boolean> {
  if (await hasServiceAccess(b)) return true;
  try {
    return !!(await chrome.permissions.request({ origins: serviceOrigins(b) }));
  } catch {
    return false;
  }
}

/**
 * The key list (manifest.json) is read from the copy inside the extension; it is still checked against the pin. Every
 * other URL goes to the network as usual.
 */
export function bundledManifestFetch(b: PrivacyBuild, local = '/privacy/keys-manifest.json', fetchFn: typeof fetch = fetch): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => (String(url) === `${b.keysBase}manifest.json` ? fetchFn(local, { credentials: 'omit' }) : fetchFn(url, init))) as typeof fetch;
}

/** The network as the web app sees it: pools read on chain, the pinned keys, the relayer and ASP. */
export async function loadNetwork(chainId: number): Promise<{ net: ShieldedNetwork; keysError: string | null }> {
  installPrivacyRuntime();
  const b = privacyBuild();
  if (!b) return { net: shieldedNetwork(chainId), keysError: 'This build has no proving keys pinned.' };
  const live = await loadLivePrivacy(rc(chainId), chainId, { pin: b.keysPin, base: b.keysBase, production: true, relayerUrl: b.relayerUrl, aspUrl: b.relayerUrl, fetchFn: bundledManifestFetch(b) });
  return { net: shieldedNetwork(chainId, null, live), keysError: live?.keysError ?? null };
}
