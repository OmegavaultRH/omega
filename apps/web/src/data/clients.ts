/** Read-only RPC clients per chain (viem via @omega/chain). Local devnet uses the URL from Settings. */
import { createReadClient, getReadableChain, type ReadClient } from '@omega/chain';
import { settingsStore, ENV_INFO, type Environment } from '../state/settings.ts';
import { createRevenueApiClient, type RevenueApiClient } from '@omega/sdk';
import { rpcOverride } from './rpcOverride.ts';

const clients = new Map<string, ReadClient>();

export function rpcUrlFor(chainId: number): string {
  if (chainId === 31337) return settingsStore.get().localRpcUrl;
  const o = rpcOverride(chainId);
  if (o) return o;
  const c = getReadableChain(chainId); // support matrix + Ethereum/Sepolia (canonical bridge reads)
  if (!c?.rpcUrls[0]) throw new Error(`no RPC for chain ${chainId}`);
  return c.rpcUrls[0];
}

export function readClient(chainId: number): ReadClient {
  const url = rpcUrlFor(chainId);
  const key = `${chainId}|${url}`;
  let rc = clients.get(key);
  if (!rc) {
    rc = createReadClient(chainId, { rpcUrl: url, timeoutMs: 15_000, retryCount: 1 });
    clients.set(key, rc);
  }
  return rc;
}

export function envChainId(env: Environment = settingsStore.get().environment): number {
  return ENV_INFO[env].chainId;
}

let api: { base: string; client: RevenueApiClient } | undefined;
export function apiClient(): RevenueApiClient {
  const base = settingsStore.get().apiBaseUrl;
  if (!api || api.base !== base) api = { base, client: createRevenueApiClient({ baseUrl: base, timeoutMs: 6_000 }) };
  return api.client;
}
