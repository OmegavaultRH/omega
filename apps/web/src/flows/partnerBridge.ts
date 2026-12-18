/**
 * Bridge route comparison and partner-bridge steps (Across, Relay) for the Bridge page.
 *
 *   canonical  Arbitrum Orbit rollup bridge: trustless, ~6.4 days out (plus a claim on Ethereum), ~10 minutes in.
 *   across     intent + relayer: quote from the keyless Across API, deposit built by Omega for the pinned SpokePool.
 *   relay      intent + solver: deposit from the Relay API, accepted only for the pinned depository and order. Once
 *              the Omega Relay contract (add-on, docs/relay-fee.md) is deployed, Relay is quoted for the deposit and
 *              the deposit goes through that contract, which adds the Omega fee (BRIDGE_FAST) on top.
 *
 * Every partner transaction is decoded and checked in @omega/security (verifyPartnerDeposit / verifyPartnerApproval)
 * against what the user asked for; a single failed check blocks signing (the review shows each check). Quotes are
 * read-only HTTP requests; nothing here signs or sends.
 */
import { encodeFunctionData, keccak256, parseAbi } from 'viem';
import {
  ACROSS_SPOKE_POOLS,
  AcrossTargetMismatchError,
  bridgeTokenPair,
  acrossSpender,
  buildAcrossDeposit,
  wrapperFee,
  NATIVE_ZERO,
  OMEGA_FEE_WRAPPER_DEPLOYMENTS,
  PARTNER_DESTINATIONS,
  bridgeAssetsTo,
  quoteAcross,
  quoteRelay,
  RELAY_DEPLOYMENTS,
  buildRelayDepositViaOmega,
  splitRelayAmount,
  relayFeeWrapperAddress,
  RelayTargetMismatchError,
  type AcrossOmegaFee,
  type AcrossQuote,
  type FetchLike,
  type PartnerAppFee,
  type PartnerBridgeRequest,
  type PartnerCall,
  type RelayQuote,
} from '@omega/chain';
import { analyzeTransaction, verifyPartnerApproval, verifyPartnerDeposit, type PartnerDepositExpectation } from '@omega/security';
import type { Material } from '@omega/domain';
import type { BridgeStep } from './bridge.ts';
import type { BuiltTx } from './swap.ts';

export type RouteId = 'canonical' | 'across' | 'relay' | 'omega';
export const TRUST_TEXT: Record<RouteId, { model: string; plain: string }> = {
  canonical: { model: 'rollup_canonical', plain: 'No middleman: the two chains move the money themselves. Slow when leaving: about a week of safety period on Ethereum.' },
  across: { model: 'intent_relayer', plain: 'Fast: a company called a relayer pays you first, and Across pays it back later. If nobody pays you in time, you get your money back.' },
  relay: { model: 'intent_relayer', plain: "Fast: a Relay partner pays you first, then gets paid back. We check that Relay's order sends the money to the address you asked for." },
  omega: { model: 'intent_canonical_settlement', plain: "The chains' own messaging checks every payout; Omega holds no reserve. A relayer pays the recipient first and is repaid from your deposit only after the chains confirm it. If nobody does in time, you get everything back, the Omega fee included." },
};

export interface RouteRow {
  id: RouteId;
  name: string;
  trustModel: string;
  trustText: string;
  /** Plain-language time to funds. */
  eta: string;
  /** Expected amount on the destination (same decimals as the input), when known. */
  receive: bigint | null;
  /** Provider fee in input-token base units (null for canonical: gas only). */
  fee: bigint | null;
  feeText: string;
  /**
   * Omega's own fast-bridge fee (BRIDGE_FAST) inside `fee`, in input-token base units: 0 when none is charged on
   * this route, null when unknown. Official bridge (BRIDGE_OFFICIAL) and Across (BRIDGE_ACROSS) are charged by Omega's
   * own fee contracts once they are deployed; 0 before that.
   */
  omegaFee: bigint | null;
  /** 'soon': the route is built but not open yet (label from the feature registry). */
  status: 'ok' | 'unavailable' | 'refused' | 'soon';
  reason?: string;
  across?: AcrossQuote;
  relay?: RelayQuote;
  /** Relay through the Omega Relay contract: the deposit Relay was quoted for, the fee on top and the contract. */
  relayOmega?: RelayOmegaRoute;
  /** Omega bridge: what the review needs to build the open step. */
  xchain?: import('./xchain.ts').XChainRouteQuote;
  /** Any-token routes: value lost to fees and price impact (bps of the input's dollar value). */
  valueLossBps?: number;
}

export interface RouteRequest extends PartnerBridgeRequest {}

/** Omega fee on a Relay route through the Omega Relay contract (fee on top of the exact Relay deposit). */
export interface RelayOmegaRoute {
  wrapper: `0x${string}`;
  bps: number;
  /** What the user asked to spend. */
  gross: bigint;
  /** What Relay is quoted for and receives (order amount). */
  deposit: bigint;
  /** Omega fee on top at the current rate. */
  fee: bigint;
}

export function destinationsFrom(originChainId: number): readonly { chainId: number; name: string }[] {
  if (originChainId === 4663) return PARTNER_DESTINATIONS;
  if (originChainId === 1) return [{ chainId: 4663, name: 'Robinhood Chain' }];
  return [];
}

export function assetsFor(originChainId: number, destinationChainId?: number): readonly ('ETH' | 'WETH' | 'USDG' | 'USDC')[] {
  if (originChainId === 4663) return destinationChainId === undefined ? ['ETH', 'WETH', 'USDG'] : bridgeAssetsTo(destinationChainId);
  return originChainId === 1 ? ['ETH', 'WETH', 'USDC'] : [];
}

export function assetDecimals(asset: 'ETH' | 'WETH' | 'USDG' | 'USDC'): number {
  return asset === 'USDG' || asset === 'USDC' ? 6 : 18;
}

function fmtSecs(s: number): string {
  if (s < 90) {
    const n = Math.max(1, Math.round(s));
    return `about ${n} second${n === 1 ? '' : 's'}`;
  }
  if (s < 5400) return `about ${Math.round(s / 60)} minutes`;
  return `about ${(s / 86_400).toFixed(1)} days`;
}

function canonicalRow(r: RouteRequest, challengeSeconds: number, officialFeeBps?: number): RouteRow {
  const t = TRUST_TEXT.canonical;
  const of = officialFeeBps !== undefined && officialFeeBps > 0 ? wrapperFee(r.amount, officialFeeBps) : { fee: 0n, net: r.amount };
  const base = { id: 'canonical' as const, name: 'Official bridge', trustModel: t.model, trustText: t.plain, fee: of.fee > 0n ? of.fee : null, omegaFee: of.fee };
  const pairOk = r.asset === 'ETH' && ((r.originChainId === 4663 && r.destinationChainId === 1) || (r.originChainId === 1 && r.destinationChainId === 4663));
  if (!pairOk) return { ...base, eta: 'n/a', receive: null, feeText: 'n/a', status: 'unavailable', reason: 'The official bridge here only moves ETH between Ethereum and Robinhood Chain (other tokens and chains aren’t built yet).' };
  const out = r.originChainId === 4663;
  return {
    ...base,
    eta: out ? `${fmtSecs(challengeSeconds)} safety period, then you collect on Ethereum` : 'about 10 minutes',
    receive: of.net,
    feeText: `${out ? 'No provider fee. Robinhood Chain gas now, Ethereum gas for the claim later.' : 'No provider fee. Ethereum gas.'} ${of.fee > 0n ? `Includes the Omega fee (${((officialFeeBps ?? 0) / 100).toFixed(2)}%).` : 'Omega fee: none yet.'}`,
    status: 'ok',
  };
}

function errRow(id: 'across' | 'relay', e: unknown): RouteRow {
  const t = TRUST_TEXT[id];
  const refused = e instanceof AcrossTargetMismatchError || e instanceof RelayTargetMismatchError || (e as { code?: string })?.code === 'target_mismatch';
  return { id, name: id === 'across' ? 'Across' : 'Relay', trustModel: t.model, trustText: t.plain, eta: 'n/a', receive: null, fee: null, feeText: 'n/a', omegaFee: null, status: refused ? 'refused' : 'unavailable', reason: ((e as Error)?.message ?? String(e)).slice(0, 300) };
}

export function acrossRow(q: AcrossQuote): RouteRow {
  const t = TRUST_TEXT.across;
  return { id: 'across', name: 'Across', trustModel: t.model, trustText: t.plain, eta: `${fmtSecs(q.estimatedFillTimeSec)} (Across estimate)`, receive: q.outputAmount, fee: q.totalFee, feeText: `Relayer capital + gas fee, taken from the amount. Plus origin-chain gas.${q.viaOmega && q.omegaFee > 0n ? ` Includes the Omega fee (${(q.viaOmega.bps / 100).toFixed(2)}%), taken by the Omega Across contract.` : ' Omega fee: none yet.'}`, omegaFee: q.omegaFee, status: 'ok', across: q };
}

export function relayRow(q: RelayQuote, viaOmega?: RelayOmegaRoute): RouteRow {
  const t = TRUST_TEXT.relay;
  if (q.valueLossBps !== undefined) {
    return { id: 'relay', name: 'Relay', trustModel: t.model, trustText: t.plain, eta: `${fmtSecs(q.timeEstimateSec)} (Relay estimate)`, receive: q.expectedOutput, fee: null, feeText: `Swap and bridge in one go. Fees and price impact together: ${(q.valueLossBps / 100).toFixed(2)}% of the value. Minimum received ${q.minimumOutput} base units. Plus origin-chain gas.${q.proxy ? ' Relay swaps your token first through its approval proxy; every step is checked before you sign.' : ''}`, omegaFee: q.omegaFee, status: 'ok', relay: q, valueLossBps: q.valueLossBps };
  }
  if (viaOmega) {
    const fee = q.totalFee + viaOmega.fee;
    return { id: 'relay', name: 'Relay', trustModel: t.model, trustText: t.plain, eta: `${fmtSecs(q.timeEstimateSec)} (Relay estimate)`, receive: q.expectedOutput, fee, feeText: `Relayer fee, taken from the amount (minimum received ${q.minimumOutput} base units). Plus origin-chain gas. Includes the Omega fee (${(viaOmega.bps / 100).toFixed(2)}%), taken by the Omega Relay contract on top of the ${viaOmega.deposit} base units Relay receives.`, omegaFee: viaOmega.fee, status: 'ok', relay: q, relayOmega: viaOmega };
  }
  return { id: 'relay', name: 'Relay', trustModel: t.model, trustText: t.plain, eta: `${fmtSecs(q.timeEstimateSec)} (Relay estimate)`, receive: q.expectedOutput, fee: q.totalFee, feeText: `Relayer fee, taken from the amount (minimum received ${q.minimumOutput} base units). Plus origin-chain gas.${q.appFee && q.omegaFee > 0n ? ` Includes the Omega fast-bridge fee (${(q.appFee.bps / 100).toFixed(2)}%).` : ' Omega fee: none yet.'}`, omegaFee: q.omegaFee, status: 'ok', relay: q };
}

/** Relay quote: through the Omega Relay contract when `relayFee` is given (deposit = amount − fee on top), else direct. */
async function quoteRelayRoute(r: RouteRequest, o: { fetchFn?: FetchLike; now?: number }, appFee?: PartnerAppFee, relayFee?: { wrapper: `0x${string}`; bps: number }): Promise<RouteRow> {
  // The Omega Relay contract deposits straight into the depository, so any-token routes (which swap first) go direct.
  if (relayFee && relayFee.bps > 0 && !r.tokens) {
    const s = splitRelayAmount(r.amount, relayFee.bps);
    const q = await quoteRelay({ ...r, amount: s.deposit }, o);
    return relayRow(q, { wrapper: relayFee.wrapper, bps: relayFee.bps, gross: r.amount, deposit: s.deposit, fee: s.fee });
  }
  return relayRow(await quoteRelay(r, { ...o, ...(appFee ? { appFee } : {}) }));
}

/** Quote every route for a request. Never throws: each provider row carries its own state. */
/**
 * `appFee`: Omega fast-bridge fee (BRIDGE_FAST, recipient OmegaFeeConfig.feeRecipient), read from the fee table.
 * Leave it out while the table is not deployed: no Omega fee is then added to any route.
 */
export async function compareRoutes(r: RouteRequest, opts: { challengeSeconds: number; fetchFn?: FetchLike; now?: number; appFee?: PartnerAppFee; acrossFee?: AcrossOmegaFee; officialFeeBps?: number; relayFee?: { wrapper: `0x${string}`; bps: number } }): Promise<RouteRow[]> {
  const o = { ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}) };
  const relayOffered = !!RELAY_DEPLOYMENTS[r.originChainId];
  const [a, rl] = await Promise.allSettled([quoteAcross(r, { ...o, ...(opts.acrossFee && opts.acrossFee.bps > 0 ? { omegaFee: opts.acrossFee } : {}) }), relayOffered ? quoteRelayRoute(r, o, opts.appFee, opts.relayFee) : Promise.reject(new Error(`Relay deposits are offered from Robinhood Chain only (no pinned Relay depository on chain ${r.originChainId}).`))]);
  return [canonicalRow(r, opts.challengeSeconds, opts.officialFeeBps), a.status === 'fulfilled' ? acrossRow(a.value) : errRow('across', a.reason), rl.status === 'fulfilled' ? rl.value : errRow('relay', rl.reason)];
}

// ------------------------------------------------------------------------------------------------ steps
const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const APPROVE = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export function partnerContractInfo(address: `0x${string}`) {
  const a = address.toLowerCase();
  for (const p of Object.values(ACROSS_SPOKE_POOLS)) if (p.address.toLowerCase() === a) return { verification: 'verified' as const, name: `Across SpokePool (chain ${p.chainId}, pinned)`, source: 'docs/research/providers-4663.md' };
  for (const d of Object.values(RELAY_DEPLOYMENTS)) if (d.depository.toLowerCase() === a) return { verification: 'verified' as const, name: 'Relay depository (pinned)', source: 'docs/research/providers-4663.md' };
  for (const d of Object.values(RELAY_DEPLOYMENTS)) if (d.approvalProxy.toLowerCase() === a) return { verification: 'verified' as const, name: 'Relay approval proxy (pinned): swaps your token, then deposits for your order', source: 'api.relay.link quotes, checked in @omega/chain checkRelayProxyDeposit' };
  for (const [chain, d] of Object.entries(OMEGA_FEE_WRAPPER_DEPLOYMENTS)) if (d.acrossWrapper && d.acrossWrapper.toLowerCase() === a) return { verification: 'verified' as const, name: `Omega Across contract (chain ${chain}): takes the Omega fee, then deposits into Across for you`, source: 'docs/economics/fees.md' };
  for (const id of Object.keys(RELAY_DEPLOYMENTS).map(Number)) if (relayFeeWrapperAddress(id)?.toLowerCase() === a) return { verification: 'verified' as const, name: `Omega Relay contract (chain ${id}): takes the Omega fee, then deposits into Relay for you`, source: 'docs/relay-fee.md' };
  return undefined;
}

function toBuilt(c: PartnerCall): BuiltTx {
  return { chainId: c.chainId, to: lc(c.to), data: c.data, value: c.value };
}

function material(tx: BuiltTx, from: `0x${string}`, r: PartnerBridgeRequest, provider: 'across' | 'relay', extra: Partial<Material>): Material {
  const p = bridgeTokenPair(r);
  const asset = p.native ? `${r.originChainId}:native` : `${r.originChainId}:${lc(p.inputToken)}`;
  return { chainId: tx.chainId, from: lc(from), to: tx.to, assetId: asset, amountRaw: r.amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), providerId: provider, ...extra };
}

function approvalStep(provider: 'across' | 'relay', r: PartnerBridgeRequest, spender: `0x${string}`, from: `0x${string}`, now: number, omegaWrapper?: `0x${string}`, amount: bigint = r.amount): BridgeStep {
  const p = bridgeTokenPair(r);
  const tx: BuiltTx = { chainId: r.originChainId, to: lc(p.inputToken), data: encodeFunctionData({ abi: APPROVE, functionName: 'approve', args: [spender, amount] }), value: 0n };
  const v = verifyPartnerApproval(tx, { provider, chainId: r.originChainId, token: p.inputToken, amount, ...(omegaWrapper ? { omegaWrapper } : {}) });
  const analysis = analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, intent: { kind: 'approve', spender: lc(spender), token: lc(p.inputToken), amount }, contractInfo: partnerContractInfo });
  const relayWho = RELAY_DEPLOYMENTS[r.originChainId]?.approvalProxy.toLowerCase() === spender.toLowerCase() ? 'Relay (it swaps your token, then bridges)' : 'the Relay depository';
  return { id: 'approve', kind: 'approve', title: `Approve exactly the amount for ${omegaWrapper ? `the Omega ${provider === 'across' ? 'Across' : 'Relay'} contract` : provider === 'across' ? 'the Across SpokePool' : relayWho}`, tx, checks: v.checks, analysis, material: material(tx, from, r, provider, { recipient: lc(spender) }) };
}

function depositStep(provider: 'across' | 'relay', r: PartnerBridgeRequest, call: PartnerCall, exp: PartnerDepositExpectation, from: `0x${string}`, now: number): BridgeStep {
  const tx = toBuilt(call);
  const v = verifyPartnerDeposit(tx, exp);
  const analysis = analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, intent: { kind: 'other', recipient: lc(r.recipient), amount: r.amount }, contractInfo: partnerContractInfo });
  return { id: 'partner_deposit', kind: 'bridge', title: `Deposit with ${provider === 'across' ? 'Across' : 'Relay'} to chain ${r.destinationChainId}`, tx, checks: v.checks, analysis, material: material(tx, from, r, provider, { destinationChainId: r.destinationChainId, recipient: lc(r.recipient) }) };
}

/** Steps for an Across quote. `allowance` is the SpokePool allowance (undefined for ETH). */
export function planAcross(q: AcrossQuote, account: `0x${string}`, allowance: bigint | undefined, now = Date.now()): BridgeStep[] {
  if (lc(account) !== lc(q.request.depositor)) throw new Error('quote was made for another account; quote again');
  const steps: BridgeStep[] = [];
  if (!q.native && (allowance ?? 0n) < q.inputAmount) steps.push(approvalStep('across', q.request, acrossSpender(q), account, now, q.viaOmega?.wrapper));
  const exp: PartnerDepositExpectation = { provider: 'across', chainId: q.request.originChainId, from: account, recipient: q.request.recipient, destinationChainId: q.request.destinationChainId, inputToken: q.native ? 'native' : q.inputToken, outputToken: q.outputToken, amount: q.inputAmount, minOutput: q.outputAmount, nowSec: Math.floor(now / 1000), ...(q.viaOmega ? { viaOmega: { wrapper: q.viaOmega.wrapper, maxFeeBps: q.viaOmega.bps } } : {}) };
  steps.push(depositStep('across', q.request, buildAcrossDeposit(q, now), exp, account, now));
  return steps;
}

/** Steps for a Relay quote. The approval (if needed) is rebuilt by Omega: exact amount to the pinned depository. */
export function planRelay(q: RelayQuote, account: `0x${string}`, allowance: bigint | undefined, now = Date.now(), viaOmega?: RelayOmegaRoute): BridgeStep[] {
  if (lc(account) !== lc(q.request.depositor)) throw new Error('quote was made for another account; quote again');
  if (now >= q.expiresAt) throw new Error('Relay quote expired; fetch a new one');
  const steps: BridgeStep[] = [];
  if (viaOmega) {
    if (q.inputAmount !== viaOmega.deposit) throw new Error('Relay quote does not match the deposit; quote again');
    const built = buildRelayDepositViaOmega(q, viaOmega.wrapper, viaOmega.bps, BigInt(Math.floor(now / 1000) + 20 * 60));
    if (built.approve && (allowance ?? 0n) < q.inputAmount + built.maxFee) steps.push(approvalStep('relay', q.request, viaOmega.wrapper, account, now, viaOmega.wrapper, q.inputAmount + built.maxFee));
    const exp: PartnerDepositExpectation = {
      provider: 'relay',
      chainId: q.request.originChainId,
      from: account,
      recipient: q.request.recipient,
      destinationChainId: q.request.destinationChainId,
      inputToken: q.inputToken,
      outputToken: q.outputCurrency,
      amount: q.inputAmount,
      minOutput: q.minimumOutput,
      relayOrder: { orderId: q.orderId, recipient: q.request.recipient, destinationChainId: q.request.destinationChainId, outputCurrency: q.outputCurrency, minimumAmount: q.minimumOutput },
      viaOmega: { wrapper: viaOmega.wrapper, maxFeeBps: viaOmega.bps },
      nowSec: Math.floor(now / 1000),
    };
    steps.push(depositStep('relay', q.request, built.deposit, exp, account, now));
    return steps;
  }
  if (q.inputToken !== 'native' && (allowance ?? 0n) < q.inputAmount) steps.push(approvalStep('relay', q.request, q.spender, account, now));
  const exp: PartnerDepositExpectation = {
    provider: 'relay',
    chainId: q.request.originChainId,
    from: account,
    recipient: q.request.recipient,
    destinationChainId: q.request.destinationChainId,
    inputToken: q.inputToken,
    outputToken: q.outputCurrency,
    amount: q.inputAmount,
    minOutput: q.minimumOutput,
    relayOrder: { orderId: q.orderId, recipient: q.request.recipient, destinationChainId: q.request.destinationChainId, outputCurrency: q.outputCurrency, minimumAmount: q.minimumOutput, ...(q.orderDeposit ? { deposit: { currency: q.orderDeposit.currency, amount: q.orderDeposit.amount } } : {}) },
    nowSec: Math.floor(now / 1000),
  };
  // Any-token quotes: q.deposit is the transaction Omega rewrote to require the order's deposit on-chain, not Relay's.
  steps.push(depositStep('relay', q.request, q.deposit, exp, account, now));
  return steps;
}

/** Spender whose allowance must cover an ERC-20 partner deposit (undefined for ETH). */
export function partnerSpender(row: RouteRow): `0x${string}` | undefined {
  if (row.across && !row.across.native) return acrossSpender(row.across);
  if (row.relay && row.relay.inputToken !== 'native') return row.relayOmega ? row.relayOmega.wrapper : row.relay.spender;
  return undefined;
}

export const NATIVE = NATIVE_ZERO;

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
