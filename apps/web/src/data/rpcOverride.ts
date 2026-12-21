/**
 * Dedicated RPC endpoints set at build time. VITE_OMEGA_BASE_RPC_URL (Base) is used for reads and for the built-in
 * wallet's Base requests when it is an https URL on an allowed provider host (csp.config.ts BASE_RPC_PROVIDERS);
 * anything else is ignored and the public RPC is used. The URL is never handed to an external wallet.
 */
const BASE_PROVIDER_HOSTS = ['base-mainnet.g.alchemy.com'];

function allowed(url: unknown, hosts: readonly string[]): string | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && hosts.includes(u.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

export function rpcOverride(chainId: number, env: Record<string, unknown> = import.meta.env): string | undefined {
  if (chainId === 8453) return allowed(env.VITE_OMEGA_BASE_RPC_URL, BASE_PROVIDER_HOSTS);
  return undefined;
}
