/**
 * Bridge route comparison (canonical vs Across vs Relay) and canonical-bridge tracking summaries for the mobile Bridge
 * screen. The quotes, the Omega fee per route and the transactions come from the shared planner in @omega/security
 * (compareRoutes, planAcross, planRelay, partnerSpender), the same code the web app and the extension use, so all
 * three build identical transactions. This file only maps the shared rows to the phone's plain-language texts:
 *   - quotes are read-only HTTP requests; a provider that fails or names an unpinned contract gets its own row state;
 *   - every partner step (an exact-amount approval when needed, then the deposit) is decoded and checked in
 *     @omega/security against what the user asked for. One failed check blocks the hand-off to the wallet.
 * Nothing here signs or sends.
 */
import {
  AcrossTargetMismatchError,
  canonicalBridgeDeployment,
  confirmPeriodSeconds,
  feeChargerFor,
  omegaFeeLine,
  PARTNER_DESTINATIONS,
  relayFeeWrapperAddress,
  RelayTargetMismatchError,
  type AcrossQuote,
  type DepositItem,
  type DepositObservation,
  type FetchLike,
  type PartnerBridgeRequest,
  type PartnerCall,
  type RelayQuote,
  type ResolvedOmegaFee,
  type WithdrawalClaimObservation,
  type WithdrawalClaimState,
} from '@omega/chain';
import {
  acrossRow as sharedAcrossRow,
  compareRoutes as sharedCompareRoutes,
  partnerSpender as sharedPartnerSpender,
  planAcross,
  planRelay,
  relayRow as sharedRelayRow,
  type PartnerCheck,
  type PartnerStep,
  type RelayOmegaRoute,
  type RouteRow as SharedRouteRow,
} from '@omega/security';
import type { Material } from '@omega/domain';
import { FEE_READ_FAILED } from './omegaFee';

export type RouteId = 'canonical' | 'across' | 'relay';
export type BridgeAsset = PartnerBridgeRequest['asset'];

export const TRUST_TEXT: Readonly<Record<RouteId, { model: string; plain: string }>> = {
  canonical: { model: 'Official bridge (no middleman)', plain: 'The network itself moves your money, so you don\'t have to trust anyone else. Going back to Ethereum is slow: you wait about a week, then collect it on Ethereum.' },
  across: { model: 'Fast, uses a middleman', plain: 'A middleman pays you right away and Across pays them back later. If nobody picks it up in time, you get your money back.' },
  relay: { model: 'Fast, uses a middleman', plain: "A middleman from Relay pays you, then gets paid back by Relay. We check that Relay's order sends the money where you asked." },
};

export interface RouteRow {
  id: RouteId;
  name: string;
  trustModel: string;
  trustText: string;
  eta: string;
  /** Expected amount on the destination (same decimals as the input for every offered pair), when known. */
  receive: bigint | null;
  /** Middleman fee in input-token base units, including any Omega fee on a fast route; null for canonical (gas only). */
  fee: bigint | null;
  feeText: string;
  /** Omega fee in input-token base units, as the shared planner computed it (0 = none on this route, null = unknown). */
  omegaFee: bigint | null;
  /** "Omega fee" line: e.g. "0.10% (0.0001 ETH)" or "None on this route yet." */
  omegaFeeText: string;
  status: 'ok' | 'unavailable' | 'refused';
  reason?: string;
  across?: AcrossQuote;
  relay?: RelayQuote;
  /** Relay through the Omega Relay contract (deposit Relay was quoted for, the Omega fee on top, the contract). */
  relayOmega?: RelayOmegaRoute;
}

export function destinationsFrom(originChainId: number): readonly { chainId: number; name: string }[] {
  if (originChainId === 4663) return PARTNER_DESTINATIONS;
  if (originChainId === 1) return [{ chainId: 4663, name: 'Robinhood Chain' }];
  return [];
}

export function assetsFor(originChainId: number): readonly BridgeAsset[] {
  return originChainId === 4663 ? ['ETH', 'WETH', 'USDG'] : originChainId === 1 ? ['ETH', 'WETH', 'USDC'] : [];
}

export const assetDecimals = (a: BridgeAsset): number => (a === 'USDG' || a === 'USDC' ? 6 : 18);

export function fmtSecs(s: number): string {
  if (s < 90) return `about ${Math.max(1, Math.round(s))} seconds`;
  if (s < 5400) return `about ${Math.round(s / 60)} minutes`;
  return `about ${(s / 86_400).toFixed(1)} days`;
}

/** Challenge period of the canonical route out of Robinhood Chain, from the verified deployment (~6.4 days). */
export function canonicalChallengeSeconds(l2ChainId = 4663): number {
  const d = canonicalBridgeDeployment(l2ChainId);
  return d ? confirmPeriodSeconds(d) : 7 * 86_400;
}

/** Omega fee input per route, from resolveOmegaFee (null = the fee table could not be read: nothing is charged). */
export interface RouteOmegaFees {
  across?: ResolvedOmegaFee | null;
  official?: ResolvedOmegaFee | null;
  /** BRIDGE_FAST: charged on Relay through the Omega Relay contract, once that contract is deployed. */
  fast?: ResolvedOmegaFee | null;
}

/** No Omega fee contract sits on this route (e.g. Relay before the Omega Relay contract, or a route from Ethereum). */
const NONE_YET = 'None on this route yet.';
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

/**
 * Omega fee options for the shared compareRoutes, exactly as the extension derives them: Across through the Omega
 * Across contract when deployed with a live rate; Relay through the Omega Relay contract when that contract exists
 * and the fee table was read on-chain; the official bridge fee only when deployed. A failed read adds nothing.
 */
export function partnerFeeOptions(originChainId: number, omega: RouteOmegaFees = {}): { acrossFee?: { wrapper: `0x${string}`; bps: number }; relayFee?: { wrapper: `0x${string}`; bps: number }; officialFeeBps?: number } {
  const fa = omega.across;
  const ff = omega.fast;
  const fo = omega.official;
  const relayWrapper = relayFeeWrapperAddress(originChainId);
  return {
    ...(fa && fa.deployed && fa.bps > 0 && fa.charger ? { acrossFee: { wrapper: fa.charger, bps: fa.bps } } : {}),
    ...(ff && ff.table.source === 'onchain' && relayWrapper && ff.bps > 0 ? { relayFee: { wrapper: relayWrapper, bps: ff.bps } } : {}),
    ...(fo && fo.deployed ? { officialFeeBps: fo.bps } : {}),
  };
}

export function canonicalRow(r: Pick<PartnerBridgeRequest, 'originChainId' | 'destinationChainId' | 'asset' | 'amount'>, challengeSeconds = canonicalChallengeSeconds(), official?: ResolvedOmegaFee | null): RouteRow {
  const t = TRUST_TEXT.canonical;
  const line = official ? omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: r.amount, bps: official.bps, deployed: official.deployed }) : null;
  // Where Omega's official-bridge fee contract is deployed (4663 → Ethereum), a missing rate is "reading" or "failed", never "none".
  const charged = !!feeChargerFor(r.originChainId, 'BRIDGE_OFFICIAL');
  const fallback = !charged ? NONE_YET : official === null ? FEE_READ_FAILED : 'Reading the live Omega fee…';
  const base = { id: 'canonical' as const, name: 'Official bridge', trustModel: t.model, trustText: t.plain, fee: null, omegaFee: line?.fee ?? 0n, omegaFeeText: line?.text ?? fallback };
  const pairOk = r.asset === 'ETH' && ((r.originChainId === 4663 && r.destinationChainId === 1) || (r.originChainId === 1 && r.destinationChainId === 4663));
  if (!pairOk) return { ...base, eta: 'n/a', receive: null, feeText: 'n/a', status: 'unavailable', reason: 'The official bridge here only moves ETH between Ethereum and Robinhood Chain.' };
  const out = r.originChainId === 4663;
  return {
    ...base,
    eta: out ? `${fmtSecs(challengeSeconds)}, then you collect it on Ethereum` : 'about 10 minutes',
    receive: line?.net ?? r.amount,
    feeText: out ? 'No middleman fee. You pay a network fee now, and an Ethereum network fee when you collect.' : 'No middleman fee. You pay the Ethereum network fee.',
    status: 'ok',
  };
}

/** Phone texts on a shared partner row; the numbers, quotes and status are the shared planner's, unchanged. */
function phoneRow(s: SharedRouteRow): RouteRow {
  const id = s.id as 'across' | 'relay';
  const t = TRUST_TEXT[id];
  const out: RouteRow = { id, name: s.name, trustModel: t.model, trustText: t.plain, eta: s.eta, receive: s.receive, fee: s.fee, feeText: 'n/a', omegaFee: s.omegaFee, omegaFeeText: 'n/a', status: s.status === 'soon' ? 'unavailable' : s.status, ...(s.reason !== undefined ? { reason: s.reason.split('\n')[0]!.slice(0, 240) } : {}), ...(s.across ? { across: s.across } : {}), ...(s.relay ? { relay: s.relay } : {}), ...(s.relayOmega ? { relayOmega: s.relayOmega } : {}) };
  if (out.status !== 'ok') return out;
  if (s.across) {
    const v = s.across.viaOmega && s.across.omegaFee > 0n;
    return { ...out, feeText: `Middleman fee, taken from the amount${v ? ', including the Omega fee' : ''}. Plus the network fee.`, omegaFeeText: v ? `${pct(s.across.viaOmega!.bps)}, included in the fee above` : NONE_YET };
  }
  if (s.relayOmega) {
    return { ...out, feeText: 'Middleman fee, taken from the amount, plus the Omega fee on top, taken by the Omega Relay contract. Plus the network fee.', omegaFeeText: `${pct(s.relayOmega.bps)}, included in the fee above` };
  }
  return { ...out, feeText: 'Middleman fee, taken from the amount. Plus the network fee.', omegaFeeText: s.relay && s.relay.omegaFee > 0n ? 'Included in the fee above' : NONE_YET };
}

export function errRow(id: 'across' | 'relay', e: unknown): RouteRow {
  const t = TRUST_TEXT[id];
  const refused = e instanceof AcrossTargetMismatchError || e instanceof RelayTargetMismatchError || (e as { code?: string } | null)?.code === 'target_mismatch';
  return { id, name: id === 'across' ? 'Across' : 'Relay', trustModel: t.model, trustText: t.plain, eta: 'n/a', receive: null, fee: null, feeText: 'n/a', omegaFee: null, omegaFeeText: 'n/a', status: refused ? 'refused' : 'unavailable', reason: ((e as Error | null)?.message ?? String(e)).split('\n')[0]!.slice(0, 240) };
}

export const acrossRow = (q: AcrossQuote): RouteRow => phoneRow(sharedAcrossRow(q));
export const relayRow = (q: RelayQuote, viaOmega?: RelayOmegaRoute): RouteRow => phoneRow(sharedRelayRow(q, viaOmega));

/**
 * Quotes every route with the shared planner. Never throws: each provider row carries its own state. The canonical row
 * keeps the phone's own Omega fee wording ("reading", "couldn't read"); its amounts equal the shared row's.
 */
export async function compareRoutes(r: PartnerBridgeRequest, opts: { challengeSeconds?: number; fetchFn?: FetchLike; now?: number; omega?: RouteOmegaFees } = {}): Promise<RouteRow[]> {
  const challengeSeconds = opts.challengeSeconds ?? canonicalChallengeSeconds();
  const rows = await sharedCompareRoutes(r, { challengeSeconds, ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}), ...partnerFeeOptions(r.originChainId, opts.omega) });
  return rows.map((s) => (s.id === 'canonical' ? canonicalRow(r, challengeSeconds, opts.omega?.official) : phoneRow(s)));
}

/**
 * A smart-contract account may not be owned by the same party on the destination chain: Relay is not offered for it
 * (same rule as the web app and the extension). `code` is the account's code on the origin chain.
 */
export function routesForAccount(rows: readonly RouteRow[], code: string | undefined): RouteRow[] {
  const smartAccount = !!code && code !== '0x' && !/^0xef0100/i.test(code);
  return smartAccount ? rows.filter((x) => x.id !== 'relay') : [...rows];
}

/** Best available row by amount received (ties: canonical first, it has no third party). */
export function bestRoute(rows: readonly RouteRow[]): RouteRow | null {
  const ok = rows.filter((x) => x.status === 'ok' && x.receive !== null);
  if (!ok.length) return null;
  return ok.reduce((x, y) => (y.receive! > x.receive! ? y : x));
}

// ------------------------------------------------------------------------------------------------ partner deposit review

/** Spender whose allowance must cover an ERC-20 partner deposit (undefined for ETH): the Omega contract when one is used. */
export function partnerSpender(row: RouteRow): `0x${string}` | undefined {
  return sharedPartnerSpender(row as unknown as SharedRouteRow);
}

export interface PartnerReview {
  provider: 'across' | 'relay';
  /** The deposit transaction (the last step). */
  tx: PartnerCall;
  /** Every step to sign, in order, from the shared planner: an exact-amount approval when needed, then the deposit. */
  steps: PartnerStep[];
  /** Checks of every step (approval checks first). */
  checks: PartnerCheck[];
  ok: boolean;
  /** True when an ERC-20 approval (exact amount) must come first. Omega never builds an unlimited approval. */
  needsApproval: boolean;
  /** Reviewed material of the deposit. */
  material: Material;
  quote: { quoteId: string; expiresAt: number; providerId: string };
}

/**
 * The partner steps the wallet would sign, planned and checked by the shared planner. `allowance` is the current
 * allowance to partnerSpender(row) (undefined for ETH). Throws when the quote is stale or made for another account.
 */
export function reviewPartnerDeposit(row: RouteRow, account: `0x${string}`, allowance: bigint | undefined, now = Date.now()): PartnerReview {
  const q = row.across ?? row.relay;
  if (!q) throw new Error('this route has no partner quote');
  if (account.toLowerCase() !== q.request.depositor.toLowerCase()) throw new Error('quote was made for another account; quote again');
  if (now >= q.expiresAt) throw new Error(`${row.name} quote expired; quote again`);
  const steps = row.across ? planAcross(row.across, account, allowance, now) : planRelay(row.relay!, account, allowance, now, row.relayOmega);
  const deposit = steps[steps.length - 1]!;
  const checks = steps.flatMap((s) => s.checks);
  const quoteId = row.across ? (row.across.quoteId ?? `across-${row.across.quoteTimestamp}`) : row.relay!.orderId;
  return {
    provider: row.id as 'across' | 'relay',
    tx: { chainId: deposit.tx.chainId, to: deposit.tx.to, data: deposit.tx.data, value: deposit.tx.value },
    steps,
    checks,
    ok: checks.every((c) => c.ok),
    needsApproval: steps.some((s) => s.id === 'approve'),
    material: deposit.material,
    quote: { quoteId, expiresAt: q.expiresAt, providerId: row.id },
  };
}

// ------------------------------------------------------------------------------------------------ canonical tracking

/** Index into the withdrawal phase list (bridge screen): -1 nothing observed, 0 sent, 1 final on L2, 2 challenge, 3 claim ready, 5 claimed. */
export function withdrawalPhase(s: WithdrawalClaimState): number {
  switch (s.kind) {
    case 'not_found':
    case 'reverted':
    case 'no_withdrawal':
      return -1;
    case 'pending':
      return 0;
    case 'waiting':
      return 2;
    case 'claimable':
      return 3;
    case 'claimed':
      return 5;
  }
}

export function describeWithdrawal(s: WithdrawalClaimState): { label: string; detail: string; tone: 'ink' | 'pending' | 'signal' | 'dotted' } {
  switch (s.kind) {
    case 'not_found':
      return { label: 'NOT FOUND', detail: 'We can\'t find this transaction on Robinhood Chain yet. Check the code, or wait a little.', tone: 'dotted' };
    case 'pending':
      return { label: 'WAITING TO CONFIRM', detail: 'Sent, but not confirmed yet.', tone: 'pending' };
    case 'reverted':
      return { label: 'FAILED', detail: 'It failed on Robinhood Chain. No money left.', tone: 'signal' };
    case 'no_withdrawal':
      return { label: 'NOT A MOVE TO ETHEREUM', detail: 'This transaction is not a move to Ethereum.', tone: 'dotted' };
    case 'waiting':
      return { label: 'WAITING PERIOD', detail: s.etaSeconds > 0 ? `Safety waiting period. You can collect it on Ethereum in ${fmtSecs(s.etaSeconds)} (estimate: Ethereum block ${s.etaL1Block}).` : `The estimated time has passed (block ${s.etaL1Block}). Waiting for the network to confirm it.`, tone: 'pending' };
    case 'claimable':
      return { label: 'READY TO COLLECT', detail: 'The waiting period is over. You can now collect your money on Ethereum. We prepare the step and your own wallet approves it.', tone: 'ink' };
    case 'claimed':
      return { label: 'COLLECTED', detail: 'Already collected on Ethereum. Nothing left to do.', tone: 'ink' };
  }
}

export function describeDepositItem(i: DepositItem): { label: string; detail: string; tone: 'ink' | 'pending' | 'signal' | 'dotted' } {
  if (i.kind === 'eth') {
    if (i.credited === true) return { label: 'ARRIVED', detail: `ETH arrived on Robinhood Chain${i.l2Block !== undefined ? ` in block ${i.l2Block}` : ''}.`, tone: 'ink' };
    if (i.credited === false) return { label: 'FAILED', detail: 'The deposit failed on Robinhood Chain.', tone: 'signal' };
    return { label: 'ON ITS WAY', detail: 'Money from Ethereum usually arrives on Robinhood Chain in about 10 minutes.', tone: 'pending' };
  }
  switch (i.state) {
    case 'not_yet_created':
      return { label: 'ON ITS WAY', detail: 'Not on Robinhood Chain yet (usually about 10 minutes after the Ethereum transaction).', tone: 'pending' };
    case 'creation_failed':
      return { label: 'CREATION FAILED', detail: 'The deposit could not be created on Robinhood Chain (technical: retryable ticket).', tone: 'signal' };
    case 'redeemed':
      return { label: 'ARRIVED', detail: 'Arrived on Robinhood Chain.', tone: 'ink' };
    case 'redeem_needed':
      return { label: 'NEEDS ONE MORE STEP', detail: `It didn\'t arrive on its own. We prepared a step to finish it for your wallet to sign${i.timeout !== undefined ? ` before ${new Date(Number(i.timeout) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}.`, tone: 'signal' };
    case 'expired_or_unknown':
      return { label: 'UNKNOWN', detail: 'We can\'t find this deposit any more, and we found no sign it arrived.', tone: 'dotted' };
  }
}

export function depositSummary(o: DepositObservation): string {
  switch (o.status) {
    case 'not_found':
      return 'We can\'t find this transaction on Ethereum yet.';
    case 'pending':
      return 'Sent on Ethereum, not confirmed yet.';
    case 'reverted':
      return 'The Ethereum transaction failed. No money was moved.';
    case 'no_messages':
      return 'This Ethereum transaction is not a move to Robinhood Chain.';
    case 'ok':
      return `${o.items.length} deposit${o.items.length === 1 ? '' : 's'} found.`;
  }
}

export function withdrawalSummary(o: WithdrawalClaimObservation): string {
  return o.messages.length ? `${o.messages.length} move${o.messages.length === 1 ? '' : 's'} to Ethereum in this transaction.` : describeWithdrawal(o.states[0] ?? { kind: 'not_found' }).detail;
}

export const isTxHash = (h: string): h is `0x${string}` => /^0x[0-9a-fA-F]{64}$/.test(h);
