/**
 * Where shielded actions can run: the shared network description (@omega/privacy config.ts) with this app's build
 * settings. Relayer and ASP: VITE_PRIVACY_RELAYER_URL (default https://relay.omegavault.tech; "off" = none) and
 * VITE_PRIVACY_ASP_URL (default: the relayer). The local devnet's addresses come from /devnet.json.
 */
import { DEFAULT_PRIVACY_RELAYER_URL, loadLivePrivacy as loadShared, serviceUrl as serviceUrlShared, type LivePrivacy } from '@omega/privacy';
import type { ReadClient } from '@omega/chain';
import { IS_PRODUCTION_BUILD, PRIVACY_KEYS_BASE, PRIVACY_KEYS_PIN } from './keys.ts';

export * from '@omega/privacy';

const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};

/** A relayer / ASP base URL: https only; local http only outside production builds (see @omega/privacy serviceUrl). */
export function serviceUrl(raw: string | undefined, fallback: string | null, production = IS_PRODUCTION_BUILD): string | null {
  return serviceUrlShared(raw, fallback, production);
}

export const PRIVACY_RELAYER_URL = serviceUrl(env.VITE_PRIVACY_RELAYER_URL, DEFAULT_PRIVACY_RELAYER_URL);
export const PRIVACY_ASP_URL = serviceUrl(env.VITE_PRIVACY_ASP_URL, PRIVACY_RELAYER_URL);

export function loadLivePrivacy(rc: ReadClient, chainId: number, o: { fetchFn?: typeof fetch; pin?: string; production?: boolean; relayerUrl?: string | null; aspUrl?: string | null } = {}): Promise<LivePrivacy | null> {
  return loadShared(rc, chainId, {
    ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
    ...(o.production !== undefined ? { production: o.production } : {}),
    pin: o.pin ?? PRIVACY_KEYS_PIN,
    base: PRIVACY_KEYS_BASE,
    relayerUrl: o.relayerUrl !== undefined ? o.relayerUrl : PRIVACY_RELAYER_URL,
    aspUrl: o.aspUrl !== undefined ? o.aspUrl : PRIVACY_ASP_URL,
  });
}
