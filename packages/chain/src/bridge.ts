/**
 * Bridge adapter interface + Arbitrum canonical bridge (Robinhood Chain ↔ Ethereum) model.
 *
 * Canonical withdrawal (docs/chain-support-matrix.md, docs/research/canonical-bridge-addresses.md):
 *   1. L2: ArbSys(0x64).withdrawEth(destination) with value, or L2GatewayRouter.outboundTransfer for ERC-20.
 *   2. The L2 batch is posted and finalizes on the parent chain.
 *   3. The assertion containing it is confirmed on Ethereum after the challenge period (~6.4 days on mainnet:
 *      Rollup.confirmPeriodBlocks() = 45,818 Ethereum blocks; docs round this to "7 days").
 *   4. The user claims on Ethereum: Outbox.executeTransaction with the proof from NodeInterface.constructOutboxProof.
 *      Built and checked in canonicalBridge.ts (observeWithdrawalClaim / buildOutboxExecute).
 * Deposits (Ethereum → Robinhood Chain) are in canonicalBridge.ts too (Inbox.depositEth, L1GatewayRouter.outboundTransfer,
 * retryable tracking and manual redeem). Nothing is broadcast here: the user's own wallet signs every step.
 * Partner bridges: Across and Relay adapters in across.ts / relay.ts; CCIP and Stargate are listed without an adapter.
 */
import { encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import type { TxEvent } from '@omega/domain';

export const ARBSYS_ADDRESS = '0x0000000000000000000000000000000000000064' as const;
export const L2_GATEWAY_ROUTER_4663 = '0x1e324b9316138ca9a73f960213621ad1aaf01b89' as const;
export const CANONICAL_CHALLENGE_PERIOD_SECONDS = 7 * 24 * 3600;

export const ARBSYS_ABI = parseAbi(['function withdrawEth(address destination) payable returns (uint256)']);
export const L2_GATEWAY_ROUTER_ABI = parseAbi(['function outboundTransfer(address _l1Token, address _to, uint256 _amount, bytes _data) payable returns (bytes)']);

export type BridgeTrustModel = 'rollup_canonical' | 'intent_relayer' | 'message_verification_network';

export interface BridgeAdapterInfo {
  id: string;
  name: string;
  trustModel: BridgeTrustModel;
  sourceChainId: number;
  /** Parent chain id (1 = Ethereum) for the canonical route. */
  destinationChainId: number;
  status: 'local_implementation' | 'blocked';
  blockers: readonly string[];
  visibility: 'public';
  /** Plain-language timing, from provider docs. */
  timing: string;
  limitations: readonly string[];
}

export interface BridgeAdapter {
  info: BridgeAdapterInfo;
  buildSourceTx(req: { asset: 'native' | { l2Token: `0x${string}`; l1Token: `0x${string}` }; amount: bigint; recipient: `0x${string}` }): { to: `0x${string}`; data: Hex; value: bigint };
}

export const CANONICAL_BRIDGE_INFO: BridgeAdapterInfo = {
  id: 'arbitrum-canonical-4663',
  name: 'Robinhood Chain canonical bridge (Arbitrum Orbit)',
  trustModel: 'rollup_canonical',
  sourceChainId: 4663,
  destinationChainId: 1,
  status: 'local_implementation',
  blockers: ['B-004'],
  visibility: 'public',
  timing: 'Deposits arrive in about 10 minutes. Withdrawals wait for the challenge period (about 6.4 days on mainnet; the docs say about 7) and then need a claim transaction on Ethereum.',
  limitations: [
    'Both sides are public; this is not a private bridge.',
    'You claim on Ethereum yourself after the challenge period, paying Ethereum gas. Omega builds the claim (outbox proof) from chain reads.',
    'Omega reads one RPC provider per chain; a wrong or stale provider can show a wrong status. Nothing is signed without your wallet.',
  ],
};

/**
 * Partner bridges. Across and Relay have adapters (across.ts, relay.ts) against pinned, on-chain-verified contracts
 * (docs/research/providers-4663.md). Chainlink CCIP is verified on-chain but not integrated; Stargate has no
 * deployment for Robinhood Chain.
 */
export const PARTNER_BRIDGES: readonly BridgeAdapterInfo[] = [
  {
    id: 'across',
    name: 'Across',
    trustModel: 'intent_relayer',
    sourceChainId: 4663,
    destinationChainId: 1,
    status: 'local_implementation',
    blockers: [],
    visibility: 'public',
    timing: 'Usually seconds (the API estimate is shown per quote). Unfilled deposits are refunded after the fill deadline.',
    limitations: ['A relayer fronts the funds and is repaid later by Across. Quotes from the keyless Across API; the deposit is built by Omega for the pinned SpokePool.'],
  },
  {
    id: 'relay',
    name: 'Relay',
    trustModel: 'intent_relayer',
    sourceChainId: 4663,
    destinationChainId: 1,
    status: 'local_implementation',
    blockers: [],
    visibility: 'public',
    timing: 'Usually seconds (the API estimate is shown per quote).',
    limitations: ["A solver fills Relay's order. The deposit comes from the Relay API and is accepted only for the pinned depository, with the order checked against your request."],
  },
  {
    id: 'chainlink-ccip',
    name: 'Chainlink CCIP',
    trustModel: 'message_verification_network',
    sourceChainId: 4663,
    destinationChainId: 1,
    status: 'blocked',
    blockers: ['B-006'],
    visibility: 'public',
    timing: 'Minutes (source finality).',
    limitations: ['Verified on-chain (Router 1.2.0) but not integrated yet; only tokens in the CCIP directory can move.'],
  },
  {
    id: 'stargate',
    name: 'Stargate',
    trustModel: 'message_verification_network',
    sourceChainId: 4663,
    destinationChainId: 1,
    status: 'blocked',
    blockers: ['B-006'],
    visibility: 'public',
    timing: 'Not available.',
    limitations: ["No Stargate pool or OFT for Robinhood Chain in Stargate's official metadata."],
  },
];

export function createCanonicalBridgeAdapter(): BridgeAdapter {
  return {
    info: CANONICAL_BRIDGE_INFO,
    buildSourceTx({ asset, amount, recipient }) {
      if (amount <= 0n) throw new Error('amount must be positive');
      const to = getAddress(recipient);
      if (asset === 'native') {
        return { to: ARBSYS_ADDRESS, data: encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'withdrawEth', args: [to] }), value: amount };
      }
      return {
        to: L2_GATEWAY_ROUTER_4663,
        data: encodeFunctionData({ abi: L2_GATEWAY_ROUTER_ABI, functionName: 'outboundTransfer', args: [getAddress(asset.l1Token), to, amount, '0x'] }),
        value: 0n,
      };
    },
  };
}

/** Observed facts about a canonical withdrawal. Each must come from a chain read, never assumed. */
export interface CanonicalWithdrawalObservation {
  l2TxHash?: `0x${string}`;
  l2Reverted?: boolean;
  /** L2 block of the withdrawal is <= the `finalized` block (batch posted and parent-chain final). */
  l2Finalized?: boolean;
  l2FinalizedBlock?: bigint;
  /** Unix seconds when the L2 tx was included. */
  l2IncludedAt?: bigint;
  /** Current unix seconds. */
  now: bigint;
  /** Outbox reports the withdrawal as already spent. */
  l1Executed?: boolean;
  l1TxHash?: `0x${string}`;
  l1Finalized?: boolean;
  l1FinalizedBlock?: bigint;
}

export function earliestClaimTime(l2IncludedAt: bigint): bigint {
  return l2IncludedAt + BigInt(CANONICAL_CHALLENGE_PERIOD_SECONDS);
}

/**
 * Map observations onto lifecycle events (bridge flow of @omega/domain). Returns the ordered events that are
 * justified by the observation, so a job can be advanced or rehydrated deterministically.
 */
export function canonicalWithdrawalEvents(o: CanonicalWithdrawalObservation): TxEvent[] {
  const ev: TxEvent[] = [];
  if (!o.l2TxHash) return ev;
  ev.push({ type: 'SOURCE_SUBMITTED', txHash: o.l2TxHash });
  if (o.l2Reverted) {
    ev.push({ type: 'REVERTED', message: 'withdrawal reverted on Robinhood Chain' });
    return ev;
  }
  if (!o.l2Finalized || o.l2FinalizedBlock === undefined) return ev;
  ev.push({ type: 'SOURCE_FINALIZED', block: o.l2FinalizedBlock });
  ev.push({ type: 'RELAYING' }); // challenge period running
  if (o.l1Executed && o.l1TxHash) {
    ev.push({ type: 'DESTINATION_SUBMITTED', txHash: o.l1TxHash });
    if (o.l1Finalized && o.l1FinalizedBlock !== undefined) ev.push({ type: 'DESTINATION_FINALIZED', block: o.l1FinalizedBlock });
    return ev;
  }
  if (o.l2IncludedAt !== undefined && o.now >= earliestClaimTime(o.l2IncludedAt)) ev.push({ type: 'CLAIM_REQUIRED' });
  return ev;
}
