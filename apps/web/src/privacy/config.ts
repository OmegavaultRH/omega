/**
 * Where shielded actions can run: the shared network description (@omega/privacy config.ts) with this app's build
 * settings. One relayer + ASP instance per chain (services/relayer runs one chain per instance):
 *  - Robinhood Chain: VITE_PRIVACY_RELAYER_URL (default https://relay.omegavault.tech; "off" = none) and
 *    VITE_PRIVACY_ASP_URL (default: the relayer).
 *  - Base: VITE_PRIVACY_RELAYER_URL_8453 (no default: unset = no Base relayer, and production builds then do not offer
 *    Base privacy pools, see @omega/domain networks.ts liveWhen) and VITE_PRIVACY_ASP_URL_8453 (default: the relayer).
 *    The production CSP allows https://relay-base.omegavault.tech (csp.config.ts DEFAULT_BASE_PRIVACY_RELAYER_ORIGIN).
 * The local devnet's addresses come from /devnet.json.
 */
import { DEFAULT_PRIVACY_RELAYER_URL, loadLivePrivacy as loadShared, serviceUrl as serviceUrlShared, type LivePrivacy } from '@omega/privacy';
import type { ReadClient } from '@omega/chain';
import { IS_PRODUCTION_BUILD, PRIVACY_KEYS_BASE, privacyKeysFor } from './keys.ts';

export * from '@omega/privacy';

const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};

/** A relayer / ASP base URL: https only; local http only outside production builds (see @omega/privacy serviceUrl). */
export function serviceUrl(raw: string | undefined, fallback: string | null, production = IS_PRODUCTION_BUILD): string | null {
  return serviceUrlShared(raw, fallback, production);
}

export const PRIVACY_RELAYER_URL = serviceUrl(env.VITE_PRIVACY_RELAYER_URL, DEFAULT_PRIVACY_RELAYER_URL);
export const PRIVACY_ASP_URL = serviceUrl(env.VITE_PRIVACY_ASP_URL, PRIVACY_RELAYER_URL);
/** Base (8453): its own relayer + ASP instance. null until configured in the build. */
export const BASE_PRIVACY_RELAYER_URL = serviceUrl(env.VITE_PRIVACY_RELAYER_URL_8453, null);
export const BASE_PRIVACY_ASP_URL = serviceUrl(env.VITE_PRIVACY_ASP_URL_8453, BASE_PRIVACY_RELAYER_URL);

/** The relayer and ASP serving `chainId`'s pools (never another chain's instance). */
export function privacyServices(chainId: number): { relayerUrl: string | null; aspUrl: string | null } {
  if (chainId === 8453) return { relayerUrl: BASE_PRIVACY_RELAYER_URL, aspUrl: BASE_PRIVACY_ASP_URL };
  return { relayerUrl: PRIVACY_RELAYER_URL, aspUrl: PRIVACY_ASP_URL };
}

export function loadLivePrivacy(rc: ReadClient, chainId: number, o: { fetchFn?: typeof fetch; pin?: string; production?: boolean; relayerUrl?: string | null; aspUrl?: string | null } = {}): Promise<LivePrivacy | null> {
  const svc = privacyServices(chainId);
  const keys = privacyKeysFor(chainId);
  return loadShared(rc, chainId, {
    ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
    ...(o.production !== undefined ? { production: o.production } : {}),
    pin: o.pin ?? keys.pin,
    base: PRIVACY_KEYS_BASE,
    manifest: keys.manifest,
    relayerUrl: o.relayerUrl !== undefined ? o.relayerUrl : svc.relayerUrl,
    aspUrl: o.aspUrl !== undefined ? o.aspUrl : svc.aspUrl,
  });
}
