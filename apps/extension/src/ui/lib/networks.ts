/**
 * Network choice in the extension pages: Robinhood Chain, Base (when this build offers it, src/shared/baseNetwork.ts)
 * and the Robinhood Chain test network. On Base the extension offers balances, receive, send and swap; the screens for
 * everything else (bridge, vaults, privacy, HoodLock, websites' approvals, permission checks) say so and offer to switch
 * back to Robinhood Chain.
 */
import type { Capability } from '@omega/domain';
import { BASE_CHAIN_ID, baseOffers, isNextChain, remoteName, remoteOffers, selectableRemoteChains } from '../../shared/baseNetwork.ts';

export const FLAVOUR: 'dev' | 'prod' = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__.flavour : 'dev';

export function networkChoices(flavour: 'dev' | 'prod' = FLAVOUR): number[] {
  // Base and the next networks (Arbitrum One, OP Mainnet, Ethereum) where this build offers them (their Omega core deployed).
  return [4663, ...selectableRemoteChains(flavour), 46630];
}

export const networkSub = (id: number): string => (id === 4663 ? 'Main network · Omega’s home' : id === BASE_CHAIN_ID || isNextChain(id) ? 'ETH, USDC, WETH · send, receive, swap' : 'Test network · play money');
export const networkShort = (id: number): string => (id === 4663 ? 'Robinhood Chain' : id === BASE_CHAIN_ID || isNextChain(id) ? remoteName(id) : 'Test network');

/** Screens that need an operation Base does not offer in the extension (route name → capability). */
export const BASE_ROUTE_NEEDS: Readonly<Record<string, Capability>> = {
  bridge: 'bridge',
  privacy: 'private_spend',
  protect: 'vault_deposit',
  vaults: 'vault_deposit',
  vault: 'vault_deposit',
  recovery: 'recovery',
  proof: 'buy_omega',
  walletconnect: 'dapp_sessions',
  security: 'approval_management',
  pair: 'vault_deposit',
};

/** The capability a route needs on this chain that this build does not offer there, or null when the route is fine. */
export function blockedOnChain(route: string, chainId: number, flavour: 'dev' | 'prod' = FLAVOUR): Capability | null {
  if (chainId !== BASE_CHAIN_ID && !isNextChain(chainId)) return null;
  const op = BASE_ROUTE_NEEDS[route];
  if (!op) return null;
  return chainId === BASE_CHAIN_ID ? (!baseOffers(op, flavour) ? op : null) : !remoteOffers(chainId, op, flavour) ? op : null;
}
