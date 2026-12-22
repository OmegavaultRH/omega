/**
 * Multichain wallet view (docs/multichain): which networks this build offers, the network filter, and ETH balances per
 * network with one honest total. See @omega/domain networks.ts for what each network offers.
 */
import { ARBITRUM, BASE, ETHEREUM, OPTIMISM, UNICHAIN, NEXT_NETWORKS, capabilityCell, cellUsable, offeredNetworks, networkByChainId, withBuildConditions, type BuildConditions, type Capability, type CapabilityCell, type NetworkInfo, type RemoteDeployed } from '@omega/domain';
import { omegaDeployment, privacyPoolKeys, remoteChain, remoteFeatureDeployed, type ReadClient } from '@omega/chain';
import { BASE_PRIVACY_RELAYER_URL, privacyServices } from '../privacy/config.ts';

/** Production shows only reviewed and live networks (Robinhood Chain and Base); local, dev and e2e builds also show `local` cells. */
export const BUILD: 'production' | 'local' = import.meta.env.MODE === 'production' ? 'production' : 'local';

/**
 * Which Omega contracts a next network's deployments file holds (Arbitrum One, OP Mainnet, Ethereum; @omega/chain
 * remoteFeatureDeployed over packages/chain/src/deployments.<chainId>.ts). Empty for every other network: Robinhood
 * Chain and Base cells do not read it.
 */
export function remoteDeployed(chainId: number): RemoteDeployed {
  if (chainId === BASE.chainId || !remoteChain(chainId)) return {};
  return { core: remoteFeatureDeployed(chainId, 'fees'), swap: remoteFeatureDeployed(chainId, 'swap'), vaults: remoteFeatureDeployed(chainId, 'vaults'), privacy: remoteFeatureDeployed(chainId, 'privacy') };
}

/** The build conditions of this app: the Base relayer and each next network's relayer. */
export function buildConditions(baseRelayer: string | null = BASE_PRIVACY_RELAYER_URL, relayerOf: (chainId: number) => string | null = (id) => privacyServices(id).relayerUrl): BuildConditions {
  const c: BuildConditions = { base_privacy_relayer: !!baseRelayer };
  for (const n of NEXT_NETWORKS) c[`privacy_relayer_${n.chainId}`] = !!relayerOf(n.chainId);
  return c;
}

/**
 * A web capability cell as THIS build offers it: Base privacy cells are `local` in the registry and become `live` when
 * the build has a Base relayer URL (VITE_PRIVACY_RELAYER_URL_8453), so a production build shows Base privacy pools
 * exactly when the founder has configured the Base relayer (docs/multichain/base-vaults-privacy.md). The next networks'
 * cells follow their deployments files (remoteDeployed) and their own relayer URLs.
 */
export function webCell(network: NetworkInfo, op: Capability, baseRelayer: string | null = BASE_PRIVACY_RELAYER_URL): CapabilityCell {
  return withBuildConditions(capabilityCell('web', network, op, remoteDeployed(network.chainId)), buildConditions(baseRelayer));
}

/** Base privacy pools are offered in this build: the cell is usable and the privacy add-on is in the Base deployments file. */
export function basePrivacyOffered(build: 'production' | 'local' = BUILD, baseRelayer: string | null = BASE_PRIVACY_RELAYER_URL): boolean {
  return cellUsable(webCell(BASE, 'private_spend', baseRelayer), build) && !!omegaDeployment(BASE.chainId, 'privacyPoolRegistry') && privacyPoolKeys(BASE.chainId).some((k) => !!omegaDeployment(BASE.chainId, k));
}

/**
 * Privacy pools on a network other than Robinhood Chain are offered in this build: Base (basePrivacyOffered), or a next
 * network whose privacy add-on is in its deployments file and whose cell is usable (its relayer URL in production).
 */
export function remotePrivacyOffered(chainId: number, build: 'production' | 'local' = BUILD): boolean {
  if (chainId === BASE.chainId) return basePrivacyOffered(build);
  const n = networkByChainId(chainId);
  return !!n && !n.home && remoteFeatureDeployed(chainId, 'privacy') && cellUsable(webCell(n, 'private_spend'), build);
}

/**
 * Extension handoffs (/handoff) on Base are offered in this build: Base is one of its networks and its Base send and
 * simulation cells are usable (the same rule as a Base send: the page test-runs the transaction from the reviewed sender
 * and sets its gas limit below Base's per-transaction cap before the wallet opens).
 */
export function baseHandoffOffered(build: 'production' | 'local' = BUILD): boolean {
  return webNetworks(build).some((n) => n.chainId === BASE.chainId) && cellUsable(capabilityCell('web', BASE, 'send'), build) && cellUsable(capabilityCell('web', BASE, 'simulation'), build);
}

/** The same rule for any network other than Robinhood Chain (Base: baseHandoffOffered). */
export function remoteHandoffOffered(chainId: number, build: 'production' | 'local' = BUILD): boolean {
  if (chainId === BASE.chainId) return baseHandoffOffered(build);
  const n = networkByChainId(chainId);
  // Next networks: only once their core is deployed (the extension offers them from then on).
  return !!n && !n.home && remoteFeatureDeployed(chainId, 'fees') && webNetworks(build).some((x) => x.chainId === chainId) && cellUsable(webCell(n, 'send'), build) && cellUsable(webCell(n, 'simulation'), build);
}

/** A network's web cell is usable in this build (any network; next networks read their deployments files). */
export function webCellUsable(chainId: number, op: Capability, build: 'production' | 'local' = BUILD): boolean {
  const n = networkByChainId(chainId);
  return !!n && cellUsable(webCell(n, op), build);
}

export const NETWORK_VIEWS = ['robinhood', 'base', 'arbitrum', 'optimism', 'unichain', 'ethereum', 'all'] as const;
export type NetworkView = (typeof NETWORK_VIEWS)[number];
/** A view of exactly one network other than Robinhood Chain. */
export type RemoteView = Exclude<NetworkView, 'robinhood' | 'all'>;

/** The network behind each single-network view (Robinhood Chain is the environment's chain, not listed here). */
export const VIEW_NETWORK: Readonly<Record<RemoteView, NetworkInfo>> = { base: BASE, arbitrum: ARBITRUM, optimism: OPTIMISM, unichain: UNICHAIN, ethereum: ETHEREUM };

export function isRemoteView(v: NetworkView): v is RemoteView {
  return v !== 'robinhood' && v !== 'all';
}

export function webNetworks(build: 'production' | 'local' = BUILD): readonly NetworkInfo[] {
  return offeredNetworks('web', build, remoteDeployed);
}

/** Next networks (Arbitrum One, OP Mainnet, Ethereum) this build offers for `op`, as views, in display order. */
export function nextViewsFor(op: Capability, build: 'production' | 'local' = BUILD): RemoteView[] {
  return remoteViews(build).filter((v) => v !== 'base' && cellUsable(webCell(VIEW_NETWORK[v], op), build));
}

/** The view of a network other than Robinhood Chain. */
export function viewOfChain(chainId: number): RemoteView | undefined {
  return (Object.keys(VIEW_NETWORK) as RemoteView[]).find((v) => VIEW_NETWORK[v].chainId === chainId);
}

/** Single-network views this build offers besides Robinhood Chain, in display order (production: Base only). */
export function remoteViews(build: 'production' | 'local' = BUILD): RemoteView[] {
  const offered = new Set(webNetworks(build).map((n) => n.id));
  return (Object.keys(VIEW_NETWORK) as RemoteView[]).filter((v) => offered.has(VIEW_NETWORK[v].id));
}

/** The view switch of this build: Robinhood Chain, each offered network, then all of them. */
export function offeredViews(build: 'production' | 'local' = BUILD): NetworkView[] {
  return ['robinhood', ...remoteViews(build), 'all'];
}

/** The view to use: a saved choice the build no longer offers falls back to Robinhood Chain. */
export function effectiveView(saved: NetworkView, build: 'production' | 'local' = BUILD): NetworkView {
  if (saved === 'robinhood') return saved;
  const remote = remoteViews(build);
  if (saved === 'all') return remote.length ? saved : 'robinhood';
  return remote.includes(saved) ? saved : 'robinhood';
}

/** Chain ids a view reads. Robinhood is always the environment's chain (mainnet, testnet or local devnet). */
export function viewChainIds(view: NetworkView, homeChainId: number, build: 'production' | 'local' = BUILD): number[] {
  if (view === 'robinhood') return [homeChainId];
  if (view === 'all') return [homeChainId, ...remoteViews(build).map((v) => VIEW_NETWORK[v].chainId)];
  return [VIEW_NETWORK[view].chainId];
}

export interface NativeBalance {
  chainId: number;
  raw: bigint;
  block: bigint;
}

export async function readNativeBalance(client: ReadClient, account: `0x${string}`): Promise<NativeBalance> {
  const [raw, block] = await Promise.all([client.client.getBalance({ address: account }), client.client.getBlockNumber({ cacheTime: 0 })]);
  return { chainId: client.chain.id, raw, block };
}

/** A balance read as the UI sees it (a query state, flattened). */
export interface NetworkRead {
  chainId: number;
  status: 'idle' | 'loading' | 'success' | 'error';
  raw?: bigint;
  updatedAt?: number;
  error?: string;
}

export type RowState = 'current' | 'stale' | 'unavailable' | 'loading';

export interface NetworkRow {
  chainId: number;
  name: string;
  state: RowState;
  /** Last known balance. For `unavailable` it is shown only with its age, never as current. */
  raw?: bigint;
  updatedAt?: number;
  error?: string;
}

export interface NetworkTotals {
  rows: NetworkRow[];
  /** Sum of rows that have a balance. */
  total: bigint;
  /** True only when every row is current: then the total is a current total. */
  complete: boolean;
  /** Networks whose balance is missing from the total, or included but out of date. */
  missing: string[];
  outdated: string[];
}

export const STALE_AFTER_MS = 120_000;

const nameOf = (chainId: number) => networkByChainId(chainId)?.name ?? (chainId === 46630 ? 'Robinhood Chain Testnet' : chainId === 31337 ? 'Local devnet' : `Chain ${chainId}`);

/**
 * One row per network and one total. A failed read keeps its last balance but is marked unavailable and is left out
 * of the total; an old read is marked stale and the total says so. Nothing old is presented as current.
 */
export function combineNetworkBalances(reads: readonly NetworkRead[], now: number, staleAfterMs = STALE_AFTER_MS): NetworkTotals {
  const rows: NetworkRow[] = reads.map((r) => {
    const base = { chainId: r.chainId, name: nameOf(r.chainId), ...(r.raw !== undefined ? { raw: r.raw } : {}), ...(r.updatedAt !== undefined ? { updatedAt: r.updatedAt } : {}), ...(r.error ? { error: r.error } : {}) };
    if (r.status === 'error') return { ...base, state: 'unavailable' as const };
    if (r.raw === undefined) return { ...base, state: 'loading' as const };
    return { ...base, state: r.updatedAt !== undefined && now - r.updatedAt > staleAfterMs ? ('stale' as const) : ('current' as const) };
  });
  const counted = rows.filter((r) => (r.state === 'current' || r.state === 'stale') && r.raw !== undefined);
  return {
    rows,
    total: counted.reduce((a, r) => a + (r.raw ?? 0n), 0n),
    complete: rows.length > 0 && rows.every((r) => r.state === 'current'),
    missing: rows.filter((r) => r.state === 'unavailable' || r.state === 'loading').map((r) => r.name),
    outdated: rows.filter((r) => r.state === 'stale').map((r) => r.name),
  };
}
