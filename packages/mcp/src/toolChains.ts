/**
 * The chains the Omega tools work on, and what each needs: its name, explorer, dollar token, block time and the
 * explorer API that gives account history and Approval logs.
 *
 *   - Robinhood Chain (4663): every tool.
 *   - A remote chain (remoteChains.ts: Base, Arbitrum One, OP Mainnet, Unichain, Ethereum): swaps once the Omega swap
 *     router is in its deployments file (`remoteFeatureDeployed(chainId, 'swap')`), sends, token checks, approvals,
 *     revokes and stealth sends once any Omega core contract is (`'swap'` or `'fees'`). A chain lights up by itself when
 *     its deployments file is generated; nothing here lists Base by hand.
 *   - Bridges (Across) leave Robinhood Chain, Ethereum (the Omega Across contract there takes the Omega fee) and every
 *     remote chain with Omega deployed whose SpokePool is pinned in across.ts.
 */
import { getAddress, type Address } from 'viem';
import { ACROSS_SPOKE_POOLS, BRIDGE_TOKENS, PARTNER_DESTINATIONS, REMOTE_CHAINS, remoteChain, remoteFeatureDeployed, USDG_4663 } from '@omega/chain';
import { ToolError } from './errors.ts';

export const ROBINHOOD_CHAIN_ID = 4663;

export interface ToolChainInfo {
  chainId: number;
  name: string;
  /** Explorer for people (links). */
  explorer: string;
  /** The chain's dollar token: USDG on Robinhood Chain, Circle's USDC elsewhere. */
  stable: { symbol: 'USDG' | 'USDC'; address: Address; decimals: number };
  /** Average seconds per block (for "about N hours" of a log scan). */
  blockSeconds: number;
  /** Keyless Blockscout API of the chain (module=account / module=logs), tried first for history and approvals. */
  blockscout: string | null;
}

const EXPLORERS: Readonly<Record<number, { explorer: string; blockscout: string | null; blockSeconds: number }>> = {
  4663: { explorer: 'https://robinhoodchain.blockscout.com', blockscout: 'https://robinhoodchain.blockscout.com', blockSeconds: 0.1 },
  8453: { explorer: 'https://basescan.org', blockscout: 'https://base.blockscout.com', blockSeconds: 2 },
  42161: { explorer: 'https://arbiscan.io', blockscout: 'https://arbitrum.blockscout.com', blockSeconds: 0.25 },
  10: { explorer: 'https://optimistic.etherscan.io', blockscout: 'https://optimism.blockscout.com', blockSeconds: 2 },
  130: { explorer: 'https://uniscan.xyz', blockscout: 'https://unichain.blockscout.com', blockSeconds: 1 },
  1: { explorer: 'https://etherscan.io', blockscout: 'https://eth.blockscout.com', blockSeconds: 12 },
};

/** Robinhood Chain or any remote chain (whether or not Omega is deployed there yet). */
export function chainInfo(chainId: number): ToolChainInfo | undefined {
  const e = EXPLORERS[chainId];
  if (chainId === ROBINHOOD_CHAIN_ID) return { chainId, name: 'Robinhood Chain', explorer: e!.explorer, stable: { symbol: 'USDG', address: getAddress(USDG_4663), decimals: 6 }, blockSeconds: e!.blockSeconds, blockscout: e!.blockscout };
  const r = remoteChain(chainId);
  if (!r) return undefined;
  return { chainId, name: r.name, explorer: e?.explorer ?? '', stable: { symbol: 'USDC', address: getAddress(r.usdc.address), decimals: r.usdc.decimals }, blockSeconds: e?.blockSeconds ?? 2, blockscout: e?.blockscout ?? null };
}

/** Chains where the Omega swap router is live: Robinhood Chain, plus remote chains whose deployments file has it. */
export function swapChainIds(): number[] {
  return [ROBINHOOD_CHAIN_ID, ...REMOTE_CHAINS.filter((c) => remoteFeatureDeployed(c.chainId, 'swap')).map((c) => c.chainId)];
}

/** Chains where Omega is deployed (any core contract): the send, token, approval, revoke and stealth tools work there. */
export function toolChainIds(): number[] {
  return [ROBINHOOD_CHAIN_ID, ...REMOTE_CHAINS.filter((c) => remoteFeatureDeployed(c.chainId, 'swap') || remoteFeatureDeployed(c.chainId, 'fees')).map((c) => c.chainId)];
}

/** Chains an Across bridge may leave from: Robinhood Chain, Ethereum, and the remote chains with Omega deployed. */
export function bridgeOriginIds(): number[] {
  const ids = [ROBINHOOD_CHAIN_ID, 1, ...toolChainIds().filter((id) => id !== ROBINHOOD_CHAIN_ID)];
  return [...new Set(ids)].filter((id) => !!ACROSS_SPOKE_POOLS[id] && !!BRIDGE_TOKENS[id]);
}

export const chainLabel = (chainId: number) => `${chainInfo(chainId)?.name ?? 'chain'} (${chainId})`;
const listOf = (ids: readonly number[]) => ids.map(chainLabel).join(', ');

/** The chain a tool runs on (default Robinhood Chain), refused unless `allowed` lists it. */
export function pickChain(chainId: number | undefined, allowed: readonly number[], what: string): ToolChainInfo {
  const id = chainId ?? ROBINHOOD_CHAIN_ID;
  if (!allowed.includes(id)) {
    const known = chainInfo(id);
    throw new ToolError(known ? `${what} on ${known.name} (${id}): not available yet, Omega's contracts for it are not deployed there. Available on ${listOf(allowed)}.` : `Chain ${id} is not supported. ${what}: available on ${listOf(allowed)}.`);
  }
  return chainInfo(id)!;
}

/** Where an Across deposit from `origin` may go: every pinned Across destination plus Robinhood Chain, but not the origin. */
export function bridgeDestinations(origin: number): { chainId: number; name: string }[] {
  const all = [{ chainId: ROBINHOOD_CHAIN_ID, name: 'Robinhood Chain' }, ...PARTNER_DESTINATIONS];
  return all.filter((d) => d.chainId !== origin && !!BRIDGE_TOKENS[d.chainId]);
}

/** Chains Etherscan's API v2 serves (of the ones Omega knows). */
const ETHERSCAN_V2_CHAINS: ReadonlySet<number> = new Set([1, 10, 130, 8453, 42161]);

/**
 * The explorer API to ask for an account's history and Approval logs, best first:
 *   1. OMEGA_EXPLORER_API_<chainId>: any Etherscan- or Blockscout-compatible `/api` URL (with a key in it if needed);
 *   2. OMEGA_ETHERSCAN_API_KEY: Etherscan's multichain API (v2), on the chains it covers (not Robinhood Chain);
 *   3. the chain's keyless Blockscout API.
 * `label` never contains a key.
 */
export function explorerApi(chainId: number, env: Record<string, string | undefined> = {}): { url: (params: Record<string, string>) => string; label: string } | null {
  const own = env[`OMEGA_EXPLORER_API_${chainId}`]?.trim();
  const join = (base: string, params: Record<string, string>) => `${base}${base.includes('?') ? '&' : '?'}${new URLSearchParams(params)}`;
  if (own && /^https:\/\/[^\s]+$/.test(own)) return { url: (p) => join(own, p), label: `the explorer API set in OMEGA_EXPLORER_API_${chainId}` };
  const key = env.OMEGA_ETHERSCAN_API_KEY?.trim();
  if (key && ETHERSCAN_V2_CHAINS.has(chainId) && /^[A-Za-z0-9]{10,64}$/.test(key)) return { url: (p) => join(`https://api.etherscan.io/v2/api?chainid=${chainId}`, { ...p, apikey: key }), label: `Etherscan API v2 (chain ${chainId})` };
  const bs = chainInfo(chainId)?.blockscout;
  return bs ? { url: (p) => join(`${bs}/api`, p), label: bs } : null;
}

/** What to tell the user when the explorer could not be read (Cloudflare challenges keyless clients on some explorers). */
export function explorerHint(chainId: number): string {
  if (!ETHERSCAN_V2_CHAINS.has(chainId)) return `Set OMEGA_EXPLORER_API_${chainId} (an Etherscan- or Blockscout-compatible API URL that answers this machine) for the history.`;
  return `Set OMEGA_ETHERSCAN_API_KEY (Etherscan API v2) or OMEGA_EXPLORER_API_${chainId} for a working explorer API on this machine.`;
}
