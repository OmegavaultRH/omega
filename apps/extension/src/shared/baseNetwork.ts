/**
 * Base (8453) in the extension: which Base operations this build offers, the Base tokens, the RPC endpoint and Base's
 * per-transaction gas cap. One place for the worker and the pages.
 *
 * What is offered is decided by the capability matrix (@omega/domain networks.ts, client `extension`): release builds
 * show only `live` / `reviewed_pilot` cells, dev and e2e builds also `local` ones (same rule as the web app). Base is a
 * network for the extension's own flows only (balances, receive, send, swap): websites and WalletConnect apps connected
 * to the extension stay on Robinhood Chain (the dapp_sessions cell is unsupported on Base).
 */
import { BASE, NEXT_NETWORKS, capabilityCell, cellUsable, networkByChainId, type Capability, type NetworkInfo, type RemoteDeployed } from '@omega/domain';
import { TX_GAS_CAP, USDC_8453, getReadableChain, remoteChain, remoteFeatureDeployed } from '@omega/chain';
import { baseRpcOverride } from './csp.ts';

export const BASE_CHAIN_ID = BASE.chainId;
/**
 * Base limits the gas of ONE transaction to 2^24 (16,777,216). The wallet never signs a Base transaction with a higher
 * gas limit: an estimate (+20 %) above it is lowered to the cap; a transaction that needs more is refused.
 */
export const BASE_TX_GAS_CAP = TX_GAS_CAP;

export type ExtensionBuild = 'production' | 'local';
/** Release builds count as production; dev and e2e builds as local. */
export const extensionBuild = (flavour: 'dev' | 'prod'): ExtensionBuild => (flavour === 'prod' ? 'production' : 'local');

/** The extension's Base cell for `op` is usable in a build of this flavour. */
export function baseOffers(op: Capability, flavour: 'dev' | 'prod'): boolean {
  return cellUsable(capabilityCell('extension', BASE, op), extensionBuild(flavour));
}

/** Plain reason shown when a Base operation is not offered in the extension. */
export const baseReason = (op: Capability): string => capabilityCell('extension', BASE, op).reason;

/** Base is a network choice in this build (its balances are offered). */
export const baseSelectable = (flavour: 'dev' | 'prod'): boolean => baseOffers('discover', flavour);

/** Chains the extension's own reviewed jobs (send, swap, approval) may be signed on, besides the dApp chains. */
export function baseJobChains(flavour: 'dev' | 'prod'): number[] {
  return baseOffers('send', flavour) || baseOffers('swap', flavour) ? [BASE_CHAIN_ID] : [];
}

/**
 * The RPC endpoint for a chain: on Base the build's dedicated provider URL when it passes baseRpcOverride, else the
 * public endpoint; on other chains the chain registry's first RPC.
 */
export function rpcUrlFor(chainId: number, build: { baseRpcUrl?: string | undefined } = {}): string | undefined {
  if (chainId === BASE_CHAIN_ID) {
    const o = baseRpcOverride(build.baseRpcUrl);
    if (o) return o;
  }
  return getReadableChain(chainId)?.rpcUrls[0];
}

/** Highest gas limit the wallet signs on a chain (Base: 2^24; the next networks: their own cap; elsewhere the general ceiling). */
export function gasCapFor(chainId: number, general: bigint): bigint {
  if (chainId === BASE_CHAIN_ID) return BASE_TX_GAS_CAP;
  const r = isNextChain(chainId) ? remoteChain(chainId) : undefined;
  return r ? (r.txGasCap < general ? r.txGasCap : general) : general;
}

// ---- the next networks (Arbitrum One, OP Mainnet, Ethereum) ----
// The same operations as Base in the extension, each offered only once that network's Omega core (and, for swaps, its
// swap router) is in its deployments file (@omega/chain remoteFeatureDeployed) and the extension cell is usable in this
// build (capped at `local` until the extension is released). Until then nothing about them shows.

/** A next network (not Robinhood Chain, not Base). */
export const isNextChain = (chainId: number): boolean => NEXT_NETWORKS.some((n) => n.chainId === chainId);

/** Which Omega contracts a next network's deployments file holds. */
export function nextDeployed(chainId: number): RemoteDeployed {
  return isNextChain(chainId) ? { core: remoteFeatureDeployed(chainId, 'fees'), swap: remoteFeatureDeployed(chainId, 'swap'), vaults: remoteFeatureDeployed(chainId, 'vaults'), privacy: remoteFeatureDeployed(chainId, 'privacy') } : {};
}

/** The extension's cell for `op` on any network other than Robinhood Chain (Base or a next network). */
export function remoteCell(chainId: number, op: Capability) {
  const n = networkByChainId(chainId) as NetworkInfo;
  return chainId === BASE_CHAIN_ID ? capabilityCell('extension', BASE, op) : capabilityCell('extension', n, op, nextDeployed(chainId));
}

/** The extension offers `op` on a network other than Robinhood Chain in a build of this flavour. */
export function remoteOffers(chainId: number, op: Capability, flavour: 'dev' | 'prod'): boolean {
  if (chainId === BASE_CHAIN_ID) return baseOffers(op, flavour);
  return isNextChain(chainId) && cellUsable(remoteCell(chainId, op), extensionBuild(flavour));
}

/** Plain reason shown when an operation is not offered on that network in the extension. */
export const remoteReason = (chainId: number, op: Capability): string => (chainId === BASE_CHAIN_ID ? baseReason(op) : remoteCell(chainId, op).reason);

/** Networks other than Robinhood Chain that are a network choice in this build: Base, then each offered next network. */
export function selectableRemoteChains(flavour: 'dev' | 'prod'): number[] {
  return [...(baseSelectable(flavour) ? [BASE_CHAIN_ID] : []), ...NEXT_NETWORKS.map((n) => n.chainId).filter((id) => remoteOffers(id, 'discover', flavour))];
}

/** Every chain other than Robinhood Chain the extension's own reviewed jobs may be signed on (Base and the next networks). */
export function remoteJobChains(flavour: 'dev' | 'prod'): number[] {
  return [...baseJobChains(flavour), ...NEXT_NETWORKS.map((n) => n.chainId).filter((id) => remoteOffers(id, 'send', flavour) || remoteOffers(id, 'swap', flavour))];
}

/** Short name of a network other than Robinhood Chain. */
export const remoteName = (chainId: number): string => (chainId === BASE_CHAIN_ID ? 'Base' : (networkByChainId(chainId)?.name ?? `Chain ${chainId}`));

/** USDC and WETH of a next network (@omega/chain REMOTE_CHAINS, read on chain). */
export function nextTokens(chainId: number): { symbol: string; name: string; decimals: number; address: `0x${string}`; evidence: string }[] {
  const r = isNextChain(chainId) ? remoteChain(chainId) : undefined;
  if (!r) return [];
  return [
    { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: r.usdc.address.toLowerCase() as `0x${string}`, evidence: `Circle's USDC on ${r.name}; name/version read on chain 2026-12-22` },
    { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, address: r.weth.toLowerCase() as `0x${string}`, evidence: `WETH on ${r.name} (Uniswap WETH9() read on chain 2026-12-22)` },
  ];
}

/** Chains whose fee includes the OP Stack data fee (Ethereum data posting), read from the GasPriceOracle predeploy. */
export const hasDataFee = (chainId: number): boolean => getReadableChain(chainId)?.finality.kind === 'op_stack';

/**
 * Base tokens offered in the extension: the same three as the web app (apps/web/src/flows/tokens.ts TOKENS_8453):
 * ETH, USDC (Circle's published address) and WETH (OP Stack predeploy).
 */
export const BASE_TOKENS = [
  { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: USDC_8453, evidence: "Circle's USDC address list + symbol/decimals read on Base 2026-12-21" },
  { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, address: '0x4200000000000000000000000000000000000006' as const, evidence: 'OP Stack WETH predeploy; symbol/decimals read on Base 2026-12-21' },
] as const;
