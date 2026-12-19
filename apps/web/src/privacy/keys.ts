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
/** Where the files live on this origin. Only a same-origin absolute path is accepted (CSP: connect-src 'self'). */
export const PRIVACY_KEYS_BASE = normalizeBase(env.VITE_PRIVACY_KEYS_BASE);
export const IS_PRODUCTION_BUILD = env.MODE === 'production';

/** The shared loader with this build's pin and key path as defaults. */
export function loadProvingKeys(o: { chainId: number; pin?: string; base?: string; production?: boolean; fetchFn?: typeof fetch }): Promise<ProvingKeys> {
  return loadShared({ ...o, pin: o.pin ?? PRIVACY_KEYS_PIN, base: o.base ?? PRIVACY_KEYS_BASE });
}
