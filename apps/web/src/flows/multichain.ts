/**
 * Multichain wallet view (docs/multichain): which networks this build offers, the network filter, and ETH balances per
 * network with one honest total. See @omega/domain networks.ts for what each network offers.
 */
import { ARBITRUM, BASE, ETHEREUM, OPTIMISM, capabilityCell, cellUsable, offeredNetworks, networkByChainId, withBuildConditions, type Capability, type CapabilityCell, type NetworkInfo } from '@omega/domain';
import { omegaDeployment, privacyPoolKeys, type ReadClient } from '@omega/chain';
import { BASE_PRIVACY_RELAYER_URL } from '../privacy/config.ts';

/** Production shows only reviewed and live networks (Robinhood Chain and Base); local, dev and e2e builds also show `local` cells. */
export const BUILD: 'production' | 'local' = import.meta.env.MODE === 'production' ? 'production' : 'local';

/**
 * A web capability cell as THIS build offers it: Base privacy cells are `local` in the registry and become `live` when
 * the build has a Base relayer URL (VITE_PRIVACY_RELAYER_URL_8453), so a production build shows Base privacy pools
 * exactly when the founder has configured the Base relayer (docs/multichain/base-vaults-privacy.md).
 */
export function webCell(network: NetworkInfo, op: Capability, baseRelayer: string | null = BASE_PRIVACY_RELAYER_URL): CapabilityCell {
  return withBuildConditions(capabilityCell('web', network, op), { base_privacy_relayer: !!baseRelayer });
}

/** Base privacy pools are offered in this build: the cell is usable and the privacy add-on is in the Base deployments file. */
export function basePrivacyOffered(build: 'production' | 'local' = BUILD, baseRelayer: string | null = BASE_PRIVACY_RELAYER_URL): boolean {
  return cellUsable(webCell(BASE, 'private_spend', baseRelayer), build) && !!omegaDeployment(BASE.chainId, 'privacyPoolRegistry') && privacyPoolKeys(BASE.chainId).some((k) => !!omegaDeployment(BASE.chainId, k));
}

export const NETWORK_VIEWS = ['robinhood', 'base', 'arbitrum', 'optimism', 'ethereum', 'all'] as const;
export type NetworkView = (typeof NETWORK_VIEWS)[number];
/** A view of exactly one network other than Robinhood Chain. */
export type RemoteView = Exclude<NetworkView, 'robinhood' | 'all'>;

/** The network behind each single-network view (Robinhood Chain is the environment's chain, not listed here). */
export const VIEW_NETWORK: Readonly<Record<RemoteView, NetworkInfo>> = { base: BASE, arbitrum: ARBITRUM, optimism: OPTIMISM, ethereum: ETHEREUM };

export function isRemoteView(v: NetworkView): v is RemoteView {
  return v !== 'robinhood' && v !== 'all';
}

export function webNetworks(build: 'production' | 'local' = BUILD): readonly NetworkInfo[] {
  return offeredNetworks('web', build);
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
