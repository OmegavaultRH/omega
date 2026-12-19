/**
 * Partner bridges (Across, Relay) for the Bridge page. The route comparison and the reviewed steps live in
 * @omega/security (partnerPlan.ts) so the extension builds and checks exactly the same transactions.
 */
import type { RouteRow as SharedRouteRow } from '@omega/security';
export { NATIVE, TRUST_TEXT, acrossRow, assetDecimals, assetsFor, compareRoutes, destinationsFrom, partnerContractInfo, partnerSpender, planAcross, planRelay, relayRow, type RelayOmegaRoute, type RouteId, type RouteRequest } from '@omega/security';

export interface RouteRow extends SharedRouteRow {
  /** Omega bridge: what the review needs to build the open step. */
  xchain?: import('./xchain.ts').XChainRouteQuote;
}

// ------------------------------------------------------------------------------------------------ tracking
export interface TrackedPartner {
  provider: 'across' | 'relay';
  originChainId: number;
  txHash: `0x${string}`;
  /** Relay request id from the quote (status is looked up by it). */
  requestId?: `0x${string}`;
  destinationChainId: number;
  at: number;
}

export const FILL_TEXT: Record<string, string> = {
  pending: 'Deposited; waiting for a relayer to fill on the destination chain.',
  waiting: 'Waiting for the deposit to be seen by Relay.',
  submitted: 'The solver submitted the fill on the destination chain.',
  filled: 'Filled: the funds were delivered on the destination chain.',
  success: 'Filled: the funds were delivered on the destination chain.',
  expired: 'Not filled before the deadline. A refund to your origin-chain address follows (batched; can take hours).',
  refunded: 'Refunded to your address on the origin chain.',
  slow_fill_requested: 'A slow fill was requested; Across will fill from its own liquidity (can take hours).',
  delayed: 'Delayed at the provider. Funds are not lost; check again later.',
  failure: 'The provider reports a failure. Relay refunds per its order terms.',
  not_indexed: 'Not indexed by the provider yet (usually a few seconds after inclusion).',
  unknown: 'The provider returned a status Omega does not recognize.',
};
