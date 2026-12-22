/**
 * Proving keys for in-browser proving: the shared loader (@omega/privacy keys.ts) with this app's build settings.
 * The files are served from this app's own origin (default /privacy/keys/, written by apps/web/scripts/privacy-keys.mjs)
 * and the build pins the manifest's sha256 (VITE_PRIVACY_KEYS_SHA256). Without a pin there are no keys and private
 * actions stay off ("not deployed").
 */
import { loadProvingKeys as loadShared, normalizeBase, type ProvingKeys } from '@omega/privacy';

export * from '@omega/privacy';

const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};

/** Build-time pin of manifest.json (lowercase hex sha256), or '' when no keys are published. */
export const PRIVACY_KEYS_PIN = (env.VITE_PRIVACY_KEYS_SHA256 ?? '').trim().toLowerCase();
/**
 * Per-chain manifests: the same key files, one manifest per chain (bound to its chain id), each pinned on its own.
 * Robinhood Chain (and the local devnet / test forks of it) use manifest.json and VITE_PRIVACY_KEYS_SHA256; Base uses
 * manifest.8453.json and VITE_PRIVACY_KEYS_SHA256_8453 (apps/web/scripts/privacy-keys.mjs --chain 8453).
 */
const CHAIN_KEYS: Readonly<Record<number, { manifest: string; pin: string }>> = {
  8453: { manifest: 'manifest.8453.json', pin: (env.VITE_PRIVACY_KEYS_SHA256_8453 ?? '').trim().toLowerCase() },
  // The next networks: manifest.<chainId>.json (privacy-keys.mjs --chain <chainId>), pinned by VITE_PRIVACY_KEYS_SHA256_<chainId>.
  42161: { manifest: 'manifest.42161.json', pin: (env.VITE_PRIVACY_KEYS_SHA256_42161 ?? '').trim().toLowerCase() },
  10: { manifest: 'manifest.10.json', pin: (env.VITE_PRIVACY_KEYS_SHA256_10 ?? '').trim().toLowerCase() },
  130: { manifest: 'manifest.130.json', pin: (env.VITE_PRIVACY_KEYS_SHA256_130 ?? '').trim().toLowerCase() },
  1: { manifest: 'manifest.1.json', pin: (env.VITE_PRIVACY_KEYS_SHA256_1 ?? '').trim().toLowerCase() },
};
export function privacyKeysFor(chainId: number): { manifest: string; pin: string } {
  return CHAIN_KEYS[chainId] ?? { manifest: 'manifest.json', pin: PRIVACY_KEYS_PIN };
}
/** Where the files live on this origin. Only a same-origin absolute path is accepted (CSP: connect-src 'self'). */
export const PRIVACY_KEYS_BASE = normalizeBase(env.VITE_PRIVACY_KEYS_BASE);
export const IS_PRODUCTION_BUILD = env.MODE === 'production';

/** The shared loader with this build's pin and key path as defaults. */
export function loadProvingKeys(o: { chainId: number; pin?: string; base?: string; manifest?: string; production?: boolean; fetchFn?: typeof fetch }): Promise<ProvingKeys> {
  const k = privacyKeysFor(o.chainId);
  return loadShared({ ...o, pin: o.pin ?? k.pin, base: o.base ?? PRIVACY_KEYS_BASE, manifest: o.manifest ?? k.manifest });
}
