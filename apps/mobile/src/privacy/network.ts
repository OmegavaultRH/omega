/**
 * The privacy pools as the phone sees them on Robinhood Chain: the same ShieldedNetwork the web app and the extension
 * build (@omega/privacy), from the deployed addresses (contracts/deployments/4663/privacy.json via @omega/chain), the
 * pools read on chain (asset, minimum, live deposit fee), the proving keys pinned in this app (phoneKeys.ts) and the
 * Omega relayer, which is also the pool's approval service (ASP).
 */
import { DEFAULT_PRIVACY_RELAYER_URL, KeysError, livePrivacyStatic, readLivePool, shieldedNetwork, type LivePrivacy, type PoolInfo, type ProvingKeys, type ShieldedNetwork } from '@omega/privacy';
import type { ReadClient } from '@omega/chain';

/** The Omega relayer: sends private withdrawals for you and publishes the approved deposits (ASP). */
export const PRIVACY_RELAYER_URL = DEFAULT_PRIVACY_RELAYER_URL;

/**
 * Everything a private action needs. `keys` is the pinned key list or the reason it could not be used; without keys the
 * network is shown as not ready (notDeployedReason) and nothing is proved.
 */
export async function loadPhoneNetwork(rc: ReadClient, chainId: number, keys: () => ProvingKeys, relayerUrl: string | null = PRIVACY_RELAYER_URL): Promise<ShieldedNetwork> {
  const st = livePrivacyStatic(chainId);
  if (!st) return shieldedNetwork(chainId);
  const pools = (await Promise.all(st.pools.map((p) => readLivePool(rc, st.registry, p)))).filter((p): p is PoolInfo => !!p);
  let k: ProvingKeys | null = null;
  let keysError: string | null = null;
  try {
    k = keys();
  } catch (e) {
    keysError = e instanceof KeysError ? e.message : 'The proving keys could not be loaded.';
  }
  const live: LivePrivacy = { static: st, pools, keys: k, keysError, relayerUrl, aspUrl: relayerUrl };
  return shieldedNetwork(chainId, null, live);
}

/** Pools the phone offers for new deposits (every active pool, ETH first). */
export function depositPools(net: ShieldedNetwork): PoolInfo[] {
  const rank = (p: PoolInfo) => (p.symbol === 'ETH' ? 0 : 1) + (p.kind === 'quantum' ? 2 : 0);
  return [...net.pools].sort((a, b) => rank(a) - rank(b));
}
