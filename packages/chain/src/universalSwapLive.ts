/**
 * Live reads of a deployed OmegaUniversalSwapAdapter that decide whether a quoted route can run through it right now:
 * the fee rate the adapter will bind (`currentFeeBps`), where it takes the fee (`feeSideFor`) and whether every venue
 * (router, PoolManager, v2 factory, extension venue, v4 hook) on the route is allowlisted (`isVenue`).
 * Read-only eth_call; nothing here signs or sends.
 */
import { getAddress, type Address } from 'viem';
import type { ReadClient } from './read.ts';
import { decodeV4Hops, UNIVERSAL_ADAPTER_ABI, UNIVERSAL_ADAPTER_DEPLOYMENTS, UNIVERSAL_LEG_KIND, UNIVERSAL_V4_HOOK_KIND, type UniversalFeeSide, type UniversalLeg } from './universalSwap.ts';

const SIDES: readonly UniversalFeeSide[] = ['input', 'middle', 'output'];
const ZERO = '0x0000000000000000000000000000000000000000';
const lc = (a: string) => a.toLowerCase() as Address;

/** The deployed adapter for a chain (from the deployments file), or undefined while it is not live. */
export function universalAdapterFor(chainId: number): Address | undefined {
  return UNIVERSAL_ADAPTER_DEPLOYMENTS[chainId];
}

/** Plain name of a leg's venue, for messages such as "The Omega swap contract does not allow … yet". */
export function universalVenueName(leg: Pick<UniversalLeg, 'kind'>): string {
  switch (leg.kind) {
    case UNIVERSAL_LEG_KIND.v2:
      return 'Uniswap v2';
    case UNIVERSAL_LEG_KIND.v3:
      return 'Uniswap v3';
    case UNIVERSAL_LEG_KIND.v4:
      return 'Uniswap v4';
    default:
      return 'the Pons launch curve';
  }
}

/** The fee rate (bps) the adapter binds for this pair right now (OmegaFeeConfig SWAP_STANDARD / SWAP_STABLE). */
export async function readUniversalFeeBps(rc: ReadClient, adapter: Address, tokenIn: Address, tokenOut: Address, blockNumber?: bigint): Promise<number> {
  const bps = await rc.client.readContract({ address: getAddress(adapter), abi: UNIVERSAL_ADAPTER_ABI, functionName: 'currentFeeBps', args: [getAddress(tokenIn), getAddress(tokenOut)], ...(blockNumber !== undefined ? { blockNumber } : {}) });
  return Number(bps);
}

export interface UniversalRouteCheck {
  adapter: Address;
  feeBps: number;
  /** Where the adapter takes the fee for this route, read from the adapter itself; null = no fee asset on the route. */
  feeSide: UniversalFeeSide | null;
  feeToken: Address | null;
  /** Venues (and v4 hooks) on the route that the adapter does not allow (yet). Empty = the route can run. */
  blocked: { venue: Address; kind: number; name: string; opensAt?: number }[];
}

/**
 * Ask the adapter about a quoted route: its live fee rate, fee placement and venue allowlist. A route is executable
 * through the adapter only when `blocked` is empty and `feeToken` equals the token the route was priced with.
 */
export async function checkUniversalRoute(rc: ReadClient, adapter: Address, route: { legs: readonly UniversalLeg[] }, tokenIn: Address, tokenOut: Address, blockNumber?: bigint): Promise<UniversalRouteCheck> {
  const at = blockNumber !== undefined ? { blockNumber } : {};
  const a = getAddress(adapter);
  const mid = route.legs.length === 2 ? route.legs[0]!.tokenOut : ZERO;
  const venueChecks: { venue: Address; kind: number; name: string }[] = [];
  for (const leg of route.legs) {
    venueChecks.push({ venue: lc(leg.venue), kind: leg.kind, name: universalVenueName(leg) });
    if (leg.kind === UNIVERSAL_LEG_KIND.v4) {
      for (const h of decodeV4Hops(leg.data) ?? []) {
        if (BigInt(h.key.hooks) !== 0n) venueChecks.push({ venue: lc(h.key.hooks), kind: UNIVERSAL_V4_HOOK_KIND, name: 'this Uniswap v4 pool type (hook)' });
      }
    }
  }
  const [feeBps, side, allowed] = await Promise.all([
    readUniversalFeeBps(rc, a, tokenIn, tokenOut, blockNumber),
    rc.client
      .readContract({ address: a, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'feeSideFor', args: [getAddress(tokenIn), getAddress(mid), getAddress(tokenOut)], ...at })
      .then(([s, t]) => ({ side: SIDES[Number(s)] ?? null, token: lc(t) }))
      .catch(() => ({ side: null, token: null })),
    Promise.all(venueChecks.map((v) => rc.client.readContract({ address: a, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'isVenue', args: [getAddress(v.venue), v.kind], ...at }))),
  ]);
  const seen = new Set<string>();
  const blocked: UniversalRouteCheck['blocked'] = venueChecks.filter((v, i) => !allowed[i] && !seen.has(v.venue) && seen.add(v.venue));
  // A blocked venue may be proposed and waiting out the adapter's 2-day timelock: say when it can be switched on.
  await Promise.all(
    blocked.map(async (b) => {
      const eta = await rc.client.readContract({ address: a, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'venueEta', args: [getAddress(b.venue)], ...at }).catch(() => 0n);
      if (eta > 0n) b.opensAt = Number(eta);
    }),
  );
  return { adapter: lc(a), feeBps, feeSide: side.side, feeToken: side.token, blocked };
}

export interface UniversalVenueStatus {
  venue: Address;
  kind: number;
  /** Allowlisted right now: routes through it run through the adapter. */
  enabled: boolean;
  /** Unix seconds when a queued proposal can be switched on (anyone may call enableVenue after it); null = not queued. */
  opensAt: number | null;
}

/**
 * Allowlist state of one venue on the adapter: enabled, queued behind the 2-day venue timelock (with the time it can be
 * switched on), or neither. Read-only.
 */
export async function readUniversalVenueStatus(rc: ReadClient, adapter: Address, venue: Address, kind: number): Promise<UniversalVenueStatus> {
  const a = getAddress(adapter);
  const [enabled, eta] = await Promise.all([
    rc.client.readContract({ address: a, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'isVenue', args: [getAddress(venue), kind] }),
    rc.client.readContract({ address: a, abi: UNIVERSAL_ADAPTER_ABI, functionName: 'venueEta', args: [getAddress(venue)] }).catch(() => 0n),
  ]);
  return { venue: lc(venue), kind, enabled, opensAt: !enabled && eta > 0n ? Number(eta) : null };
}

/** "17 Dec 2026, 17:28 UTC": the plain form used for opening times everywhere. */
export function formatOpensAt(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  return `${d.getUTCDate()} ${m} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}
