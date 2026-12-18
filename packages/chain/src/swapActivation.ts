/**
 * Switching on swap routes: every venue proposed on the OmegaUniversalSwapAdapter and every router proposed on the
 * legacy OmegaSwapFeeAdapter, read from the chain, with its waiting-period end (ETA) and state.
 *
 * Both contracts let ANYONE finish a proposal once its public waiting period is over (`enableVenue(address)`,
 * `enableRouter(address)`; no role). Proposals are found from the contracts' own events (VenueProposed / RouterProposed)
 * and each one's state is then read live (venueEta / venueEnabled / venueKindPlusOne, routerEta / routerEnabled), so a
 * cancelled, removed or already switched-on proposal shows as such. "Ready" is judged on the CHAIN's clock (latest block
 * timestamp), the same clock the contract checks. Read-only, except the calldata builders (nothing here signs or sends).
 */
import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, type Address, type Hex } from 'viem';
import type { ReadClient } from './read.ts';
import { OMEGA_DEPLOYMENTS, omegaDeployment } from './deployments.ts';
import { UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';
import { PONS_4663, UNISWAP_V2_DEPLOYMENTS } from './launchpads.ts';

const lc = (a: string) => a.toLowerCase() as Address;

export const ACTIVATION_UNIVERSAL_ABI = parseAbi([
  'event VenueProposed(address indexed venue, uint8 indexed kind, uint64 eta)',
  'function venueEta(address) view returns (uint64)',
  'function venueEnabled(address) view returns (bool)',
  'function venueKindPlusOne(address) view returns (uint8)',
  'function enableVenue(address venue)',
  'error VenueNotProposed(address venue)',
  'error VenueTimelocked(address venue, uint64 eta)',
]);
export const ACTIVATION_LEGACY_ABI = parseAbi([
  'event RouterProposed(address indexed router, uint64 eta)',
  'function routerEta(address) view returns (uint64)',
  'function routerEnabled(address) view returns (bool)',
  'function enableRouter(address router)',
  'error RouterNotProposed(address router)',
  'error RouterTimelocked(address router, uint64 eta)',
]);
const VENUE_PROPOSED = parseAbiItem('event VenueProposed(address indexed venue, uint8 indexed kind, uint64 eta)');
const ROUTER_PROPOSED = parseAbiItem('event RouterProposed(address indexed router, uint64 eta)');

/** The public RPC answers eth_getLogs over at most 100,000 blocks per request. */
export const ACTIVATION_LOG_CHUNK = 100_000n;

export type ActivationState = 'waiting' | 'ready' | 'on' | 'withdrawn';

export interface ActivationItem {
  contract: 'universal' | 'legacy';
  /** The contract that is switched on (adapter) and the address being switched on (venue / router). */
  adapter: Address;
  target: Address;
  /** Universal adapter venue kind (0 v3 router, 1 v4 PoolManager, 2 venue contract, 3 v4 hook, 4 v2 factory); null for a router. */
  kind: number | null;
  /** Plain name, e.g. "Uniswap v3 router". */
  name: string;
  /** What switching it on opens, in plain words. */
  opens: string;
  /** Unix seconds after which anyone may switch it on (from the contract now, else from the proposal event). */
  eta: number;
  state: ActivationState;
}

export interface ActivationSnapshot {
  items: ActivationItem[];
  /** Latest block number and its timestamp (the contract's clock). */
  block: bigint;
  chainTime: number;
  /** Range searched for proposals. */
  fromBlock: bigint;
}

/** Plain names for the known 4663 venues; anything else falls back to its kind. */
export function activationTargetName(chainId: number, contract: 'universal' | 'legacy', target: Address, kind: number | null): { name: string; opens: string } {
  const t = lc(target);
  const v3 = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (contract === 'legacy') {
    return v3 && t === lc(v3.swapRouter02) ? { name: 'Uniswap v3 router (first swap adapter)', opens: 'Single-pool swaps through the first, fixed-fee swap adapter' } : { name: 'Router (first swap adapter)', opens: 'Swaps through the first swap adapter on this router' };
  }
  if (v3 && t === lc(v3.swapRouter02) && kind === 0) return { name: 'Uniswap v3 router', opens: 'Uniswap v3 pools on the earlier swap adapter' };
  if (UNISWAP_V2_DEPLOYMENTS[chainId] && t === lc(UNISWAP_V2_DEPLOYMENTS[chainId]!.factory) && kind === 4) return { name: 'Uniswap v2', opens: 'Uniswap v2 pairs on the earlier swap adapter' };
  if (chainId === 4663 && t === PONS_4663.v3Hook && kind === 3) return { name: 'Pons v3 pools (Uniswap v4 hook)', opens: 'Pons v3 launch pools on the earlier swap adapter' };
  if (chainId === 4663 && t === PONS_4663.v2Hook && kind === 3) return { name: 'Pons v2 graduated pools (Uniswap v4 hook)', opens: 'Pons v2 tokens that left their curve, on the earlier swap adapter' };
  const pons = omegaDeployment(chainId, 'ponsV2Venue');
  if (pons && t === lc(pons) && kind === 2) return { name: 'Pons launch curve', opens: 'Pons v2 tokens still on their launch curve, on the earlier swap adapter' };
  switch (kind) {
    case 0:
      return { name: 'Uniswap v3 router', opens: 'This Uniswap v3 router on the earlier swap adapter' };
    case 1:
      return { name: 'Uniswap v4', opens: 'Uniswap v4 pools on the earlier swap adapter' };
    case 2:
      return { name: 'Venue contract', opens: 'This venue contract on the earlier swap adapter' };
    case 3:
      return { name: 'Uniswap v4 hook', opens: 'v4 pools with this hook on the earlier swap adapter' };
    case 4:
      return { name: 'Uniswap v2', opens: 'These v2 pairs on the earlier swap adapter' };
    default:
      return { name: 'Venue', opens: 'This venue on the earlier swap adapter' };
  }
}

/** State from what the contract says now. `eta` 0 and not enabled = the proposal was cancelled or the venue removed. */
export function activationState(enabled: boolean, eta: number, chainTime: number): ActivationState {
  if (enabled) return 'on';
  if (eta === 0) return 'withdrawn';
  return chainTime >= eta ? 'ready' : 'waiting';
}

/** First block to search for proposals: the deployment's first transaction, else the last 400,000 blocks. */
export function activationFromBlock(chainId: number, latest: bigint): bigint {
  const blocks = (OMEGA_DEPLOYMENTS[chainId]?.transactions ?? []).map((t) => t.block).filter((b): b is number => Number.isFinite(b));
  if (blocks.length) return BigInt(Math.min(...blocks));
  return latest > 400_000n ? latest - 400_000n : 0n;
}

async function chunkedLogs<T>(from: bigint, to: bigint, fetch: (a: bigint, b: bigint) => Promise<T[]>, concurrency = 4): Promise<T[]> {
  const ranges: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += ACTIVATION_LOG_CHUNK) ranges.push([a, a + ACTIVATION_LOG_CHUNK - 1n < to ? a + ACTIVATION_LOG_CHUNK - 1n : to]);
  const out: T[][] = new Array(ranges.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, ranges.length) }, async () => {
      while (next < ranges.length) {
        const i = next++;
        out[i] = await fetch(ranges[i]![0], ranges[i]![1]);
      }
    }),
  );
  return out.flat();
}

/**
 * Every proposed venue (universal adapter) and router (legacy adapter) on this chain, with its live state. Adapters
 * default to the deployments file; pass them to read another deployment.
 */
export async function readSwapActivation(rc: ReadClient, opts: { universal?: Address | null; legacy?: Address | null; fromBlock?: bigint } = {}): Promise<ActivationSnapshot> {
  const chainId = rc.chain.id;
  const universal = opts.universal === undefined ? omegaDeployment(chainId, 'universalSwapAdapter') : opts.universal; // the core adapter (proposals), not the swap router add-on
  const legacy = opts.legacy === undefined ? omegaDeployment(chainId, 'swapFeeAdapter') : opts.legacy;
  const head = await rc.client.getBlock({ blockTag: 'latest' });
  const block = head.number!;
  const chainTime = Number(head.timestamp);
  const fromBlock = opts.fromBlock ?? activationFromBlock(chainId, block);
  const at = { blockNumber: block };

  const [venueLogs, routerLogs] = await Promise.all([
    universal ? chunkedLogs(fromBlock, block, (a, b) => rc.client.getLogs({ address: getAddress(universal), event: VENUE_PROPOSED, fromBlock: a, toBlock: b })) : Promise.resolve([]),
    legacy ? chunkedLogs(fromBlock, block, (a, b) => rc.client.getLogs({ address: getAddress(legacy), event: ROUTER_PROPOSED, fromBlock: a, toBlock: b })) : Promise.resolve([]),
  ]);

  // Latest proposal per address (a venue may be proposed, cancelled and proposed again).
  const venues = new Map<Address, { kind: number; eta: number }>();
  for (const l of venueLogs) venues.set(lc(l.args.venue!), { kind: Number(l.args.kind), eta: Number(l.args.eta) });
  const routers = new Map<Address, { eta: number }>();
  for (const l of routerLogs) routers.set(lc(l.args.router!), { eta: Number(l.args.eta) });

  const items: ActivationItem[] = [];
  await Promise.all([
    ...[...venues].map(async ([venue, p]) => {
      const a = getAddress(universal!);
      const [eta, enabled, kindPlusOne] = await Promise.all([
        rc.client.readContract({ address: a, abi: ACTIVATION_UNIVERSAL_ABI, functionName: 'venueEta', args: [getAddress(venue)], ...at }),
        rc.client.readContract({ address: a, abi: ACTIVATION_UNIVERSAL_ABI, functionName: 'venueEnabled', args: [getAddress(venue)], ...at }),
        rc.client.readContract({ address: a, abi: ACTIVATION_UNIVERSAL_ABI, functionName: 'venueKindPlusOne', args: [getAddress(venue)], ...at }),
      ]);
      const kind = kindPlusOne > 0 ? Number(kindPlusOne) - 1 : p.kind;
      const n = Number(eta);
      items.push({ contract: 'universal', adapter: lc(a), target: venue, kind, ...activationTargetName(chainId, 'universal', venue, kind), eta: n || p.eta, state: activationState(enabled, n, chainTime) });
    }),
    ...[...routers].map(async ([router, p]) => {
      const a = getAddress(legacy!);
      const [eta, enabled] = await Promise.all([
        rc.client.readContract({ address: a, abi: ACTIVATION_LEGACY_ABI, functionName: 'routerEta', args: [getAddress(router)], ...at }),
        rc.client.readContract({ address: a, abi: ACTIVATION_LEGACY_ABI, functionName: 'routerEnabled', args: [getAddress(router)], ...at }),
      ]);
      const n = Number(eta);
      items.push({ contract: 'legacy', adapter: lc(a), target: router, kind: null, ...activationTargetName(chainId, 'legacy', router, null), eta: n || p.eta, state: activationState(enabled, n, chainTime) });
    }),
  ]);
  // Universal adapter first (v3 router first: it is the main switch), then by ETA, then the legacy router(s).
  items.sort((x, y) => (x.contract === y.contract ? x.eta - y.eta || (x.target < y.target ? -1 : 1) : x.contract === 'universal' ? -1 : 1));
  return { items, block, chainTime, fromBlock };
}

/** Calldata that switches one item on (`enableVenue` / `enableRouter`). Anyone may send it after the ETA. */
export function activationCall(item: Pick<ActivationItem, 'contract' | 'adapter' | 'target'>): { to: Address; data: Hex; value: 0n } {
  const data =
    item.contract === 'universal'
      ? encodeFunctionData({ abi: ACTIVATION_UNIVERSAL_ABI, functionName: 'enableVenue', args: [getAddress(item.target)] })
      : encodeFunctionData({ abi: ACTIVATION_LEGACY_ABI, functionName: 'enableRouter', args: [getAddress(item.target)] });
  return { to: lc(item.adapter), data, value: 0n };
}

/**
 * Dry-run of the switch-on call from `from` at the latest block (eth_call): null when it would succeed, else a plain
 * reason. Used right before the review so nobody is asked to sign a transaction that would fail.
 */
export async function simulateActivation(rc: ReadClient, item: Pick<ActivationItem, 'contract' | 'adapter' | 'target'>, from: Address): Promise<string | null> {
  try {
    if (item.contract === 'universal') await rc.client.simulateContract({ account: getAddress(from), address: getAddress(item.adapter), abi: ACTIVATION_UNIVERSAL_ABI, functionName: 'enableVenue', args: [getAddress(item.target)] });
    else await rc.client.simulateContract({ account: getAddress(from), address: getAddress(item.adapter), abi: ACTIVATION_LEGACY_ABI, functionName: 'enableRouter', args: [getAddress(item.target)] });
    return null;
  } catch (e) {
    const msg = String((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? e);
    if (/Timelocked/.test(msg)) return 'The waiting period has not ended on the chain yet. Try again in a moment.';
    if (/NotProposed/.test(msg)) return 'This is no longer waiting to be switched on (it was cancelled, removed or already switched on).';
    return `The network says this would fail: ${msg.slice(0, 200)}`;
  }
}

/** "1 d 14 h 49 min", "12 min 05 s", "now". */
export function formatActivationCountdown(seconds: number): string {
  if (seconds <= 0) return 'now';
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d} d ${h} h ${String(m).padStart(2, '0')} min`;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  return `${m} min ${String(s).padStart(2, '0')} s`;
}

/** "17 Dec 2026, 17:27:23 UTC": exact to the second (the contract compares seconds). */
export function formatUtcSeconds(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${m} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** "17 Dec 2026, 18:27:23 CET" — the same instant in Central European time (CET in winter, CEST in summer). */
export function formatCet(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' }).formatToParts(d);
  const g = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  const tz = g('timeZoneName').replace(/^GMT\+1$/, 'CET').replace(/^GMT\+2$/, 'CEST');
  return `${g('day')} ${g('month')} ${g('year')}, ${g('hour')}:${g('minute')}:${g('second')} ${tz}`;
}
