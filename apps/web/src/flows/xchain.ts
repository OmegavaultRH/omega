/**
 * Omega's own bridge (contracts/src/xchain, docs/xchain.md): availability, quote, steps and tracking for the Bridge page.
 *
 *   open            source chain, your wallet: the Omega bridge contract holds your amount (Omega fee included) and
 *                   names what the recipient must get on the other chain and a 1-hour deadline
 *   (relayer)       an independent relayer pays the recipient on the other chain from its own funds
 *   cancelExpired   other chain, anyone: after the deadline, closes an unfilled transfer → full refund (fee included)
 *   refund          source chain, anyone: after the deadline + grace period, full refund without any message
 *
 * The contract address comes only from the deployments file (@omega/chain xchainDeployment); the destination contract
 * is the source contract's `peer()`, read from the chain, never typed in. Nothing here signs or sends: every step goes
 * through the same review, write gate, live acknowledgement and wallet as the other bridges.
 */
import { keccak256 } from 'viem';
import {
  OMEGA_XCHAIN_ENDPOINT_ABI,
  XCHAIN_DEFAULT_FILL_WINDOW_SECONDS,
  XCHAIN_OPEN_DEADLINE_SECONDS,
  buildXChainApproval,
  buildXChainCancel,
  buildXChainOpen,
  buildXChainRefund,
  xchainDeployment,
  xchainFee,
  type ReadClient,
  type RetryableGas,
  type XChainDeployment,
  type XChainIntent,
} from '@omega/chain';
import { analyzeTransaction, decodeCalldata } from '@omega/security';
import type { Material } from '@omega/domain';
import type { BridgeStep } from './bridge.ts';
import type { BuiltTx, ReviewCheck } from './swap.ts';
import type { Environment } from '../state/settings.ts';

type Addr = `0x${string}`;
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const lc = (a: string) => a.toLowerCase() as Addr;

export const XCHAIN_PROVIDER_ID = 'omega-xchain';
export const XCHAIN_TRUST = { model: 'intent_canonical_settlement', plain: "The chains' own messaging checks every payout; Omega holds no reserve. A relayer pays the recipient first and gets your deposit only after the chains confirm it. If nobody does in time, you get everything back, the Omega fee included." } as const;
/** Default relayer margin the user offers (0.25%), editable between 0 and 5%. */
export const XCHAIN_DEFAULT_MARGIN_BPS = 25;
export const XCHAIN_MAX_MARGIN_BPS = 500;

/** Tokens on each side of the route (the endpoint limits decide what is accepted on chain). */
export const XCHAIN_ASSETS: Readonly<Record<number, Readonly<Record<string, Addr | null>>>> = {
  4663: { ETH: null, WETH: '0x0bd7d308f8e1639fab988df18a8011f41eacad73' },
  1: { ETH: null, WETH: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
};

/** Source endpoints offered in an environment (mainnet only; testnet and local have none). */
export function xchainSource(env: Environment, originChainId: number, lookup?: Parameters<typeof xchainDeployment>[1]): XChainDeployment | null {
  if (env !== 'mainnet') return null;
  return xchainDeployment(originChainId, lookup) ?? null;
}

export function xchainAssetPair(originChainId: number, destinationChainId: number, asset: string): { input: Addr | null; output: Addr | null } | null {
  const a = XCHAIN_ASSETS[originChainId];
  const b = XCHAIN_ASSETS[destinationChainId];
  if (!a || !b || !(asset in a) || !(asset in b)) return null;
  return { input: a[asset]!, output: b[asset]! };
}

/** "You receive at least": the amount after the Omega fee, minus the margin offered to the relayer. */
export function xchainOutput(amount: bigint, feeBps: number, marginBps: number): { fee: bigint; net: bigint; margin: bigint; output: bigint } {
  if (!Number.isInteger(marginBps) || marginBps < 0 || marginBps > XCHAIN_MAX_MARGIN_BPS) throw new Error('relayer margin must be between 0% and 5%');
  const { fee, net } = xchainFee(amount, feeBps);
  const margin = (net * BigInt(marginBps)) / 10_000n;
  return { fee, net, margin, output: net - margin };
}

/** "0.25" or "0.25%" → 25; refuses more than 2 decimals or more than 5%. */
export function parseMarginPercent(s: string): number {
  const t = s.trim().replace(/%$/, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new Error('Enter the relayer margin as a percent, e.g. 0.25');
  const bps = Math.round(Number(t) * 100);
  if (bps > XCHAIN_MAX_MARGIN_BPS) throw new Error('The relayer margin can be at most 5%');
  return bps;
}

export interface XChainLive {
  peer: Addr | null;
  paused: boolean;
  perIntent: bigint;
  window: bigint;
  fee: bigint;
  bps: number;
}

/** Live reads from the source endpoint (one chain, read-only). */
export async function readXChainLive(rc: Pick<ReadClient, 'client'>, endpoint: Addr, asset: Addr | null, amount: bigint): Promise<XChainLive> {
  const r = (fn: string, args: readonly unknown[] = []) => rc.client.readContract({ address: endpoint, abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: fn as never, args: args as never });
  const [peer, paused, intake, quote] = (await Promise.all([r('peer'), r('paused'), r('availableIntake', [asset ?? ZERO]), r('quoteFee', [amount])])) as [Addr, boolean, readonly [bigint, bigint], readonly [bigint, number, bigint]];
  return { peer: /^0x0{40}$/i.test(peer) ? null : lc(peer), paused, perIntent: intake[0], window: intake[1], fee: quote[0], bps: Number(quote[1]) };
}

/** Why a transfer cannot be opened right now (null = it can). Plain words. */
export function xchainBlocker(live: XChainLive, amount: bigint): string | null {
  if (!live.peer) return 'Not open yet: the Omega bridge contract on the other chain still has to be connected.';
  if (live.paused) return 'Paused for new transfers right now. Transfers already sent keep settling and refunds keep working.';
  if (live.perIntent === 0n) return 'This token is not accepted by the Omega bridge yet.';
  if (amount > live.perIntent) return `Above the limit per transfer (${live.perIntent} base units). Send less, or use another route.`;
  if (amount > live.window) return 'The daily limit is used up for now. Try a smaller amount or later.';
  return null;
}

export interface XChainOpenInput {
  src: XChainDeployment;
  /** Destination endpoint = the source endpoint's peer(), read from the chain. */
  peer: Addr;
  from: Addr;
  recipient: Addr;
  asset: string;
  input: Addr | null;
  output: Addr | null;
  amount: bigint;
  /** Live Omega fee rate (BRIDGE_XCHAIN), the cap signed into the call. */
  bps: number;
  outputAmount: bigint;
  /** ERC-20 allowance of the endpoint (undefined for ETH). */
  allowance?: bigint;
  now?: number;
}

function contractInfo(endpoint: Addr) {
  return (a: Addr) => (a.toLowerCase() === endpoint.toLowerCase() ? { verification: 'verified' as const, name: 'Omega bridge contract (from the Omega deployments file)', source: 'docs/xchain.md' } : undefined);
}

function material(tx: BuiltTx, from: Addr, assetId: string, amount: bigint, extra: Partial<Material>): Material {
  return { chainId: tx.chainId, from: lc(from), to: tx.to, assetId, amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), providerId: XCHAIN_PROVIDER_ID, ...extra };
}

const chainLabel = (id: number) => (id === 4663 ? 'Robinhood Chain' : id === 1 ? 'Ethereum' : `chain ${id}`);

/** Steps to open a transfer: exact approval (ERC-20 only, when needed) + open. */
export function planXChainOpen(p: XChainOpenInput): BridgeStep[] {
  const now = p.now ?? Date.now();
  const nowSec = BigInt(Math.floor(now / 1000));
  const ep = lc(p.src.endpoint);
  const dst = p.src.peerChainId;
  const steps: BridgeStep[] = [];
  const assetId = `${p.src.chainId}:${p.input ? lc(p.input) : 'native'}`;
  if (p.input && (p.allowance ?? 0n) < p.amount) {
    const a = buildXChainApproval(p.src.chainId, p.input, ep, p.amount);
    const tx: BuiltTx = { chainId: a.chainId, to: lc(a.to), data: a.data, value: 0n };
    const d = decodeCalldata(tx.to, tx.data, 0n);
    const checks: ReviewCheck[] = [
      { label: 'Approves the Omega bridge contract', ok: d.kind === 'erc20_approve' && d.spender === ep, detail: d.spender ?? 'not decoded' },
      { label: 'Exact amount, not unlimited', ok: d.amount === p.amount, detail: `${d.amount ?? '?'} base units` },
      { label: 'Token is the one you chose', ok: tx.to === lc(p.input), detail: tx.to },
    ];
    steps.push({ id: 'approve', kind: 'approve', title: `Approve exactly ${p.asset} for the Omega bridge`, tx, checks, analysis: analyzeTransaction({ from: p.from, to: tx.to, data: tx.data, value: 0n }, { chainId: tx.chainId, now, intent: { kind: 'approve', spender: ep, token: lc(p.input), amount: p.amount }, contractInfo: contractInfo(ep) }), material: material(tx, p.from, assetId, p.amount, { recipient: ep }) });
  }
  const fillDeadline = nowSec + BigInt(XCHAIN_DEFAULT_FILL_WINDOW_SECONDS);
  const c = buildXChainOpen(p.src.chainId, ep, { inputAsset: p.input, amount: p.amount, outputAsset: p.output, outputAmount: p.outputAmount, recipient: p.recipient, fillDeadline, maxFeeBps: p.bps, deadline: nowSec + BigInt(XCHAIN_OPEN_DEADLINE_SECONDS) }, nowSec);
  const tx: BuiltTx = { chainId: c.chainId, to: lc(c.to), data: c.data, value: c.value };
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const fd = d.args.fillDeadline as bigint | undefined;
  const { fee } = xchainFee(p.amount, p.bps);
  const checks: ReviewCheck[] = [
    { label: 'Calls the Omega bridge contract from the deployments file', ok: tx.to === ep && tx.chainId === p.src.chainId, detail: tx.to },
    { label: `The Omega bridge contract on ${chainLabel(dst)} is connected`, ok: /^0x[0-9a-f]{40}$/.test(p.peer) && !/^0x0{40}$/.test(p.peer), detail: p.peer },
    { label: `Recipient on ${chainLabel(dst)} is the one you entered`, ok: d.kind === 'bridge' && d.recipient === lc(p.recipient), detail: d.recipient ?? 'not decoded' },
    { label: 'Amount is the one you entered', ok: d.amount === p.amount, detail: `${d.amount ?? '?'} base units` },
    { label: 'The recipient must get at least the amount shown', ok: d.amountMin === p.outputAmount, detail: `${d.amountMin ?? '?'} base units` },
    { label: 'Omega fee is capped at the rate shown', ok: d.args.omegaMaxFeeBps === p.bps, detail: `${fee} base units (${(p.bps / 100).toFixed(2)}%), only if delivered` },
    { label: 'Deadline for a relayer: 1 hour', ok: fd !== undefined && fd >= nowSec + 3500n && fd <= nowSec + 3700n, detail: fd !== undefined ? `unix ${fd}` : 'not decoded' },
    p.input ? { label: 'Sends no ETH (token transfer)', ok: tx.value === 0n, detail: `${tx.value} wei` } : { label: 'ETH sent equals the amount', ok: tx.value === p.amount, detail: `${tx.value} wei` },
  ];
  steps.push({
    id: 'xchain_open',
    kind: 'bridge',
    title: `Send ${p.asset} to ${chainLabel(dst)} with the Omega bridge`,
    tx,
    checks,
    analysis: analyzeTransaction({ from: p.from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, intent: { kind: 'other', recipient: lc(p.recipient), amount: p.amount }, contractInfo: contractInfo(ep) }),
    material: material(tx, p.from, assetId, p.amount, { destinationChainId: dst, recipient: lc(p.recipient) }),
  });
  return steps;
}

/**
 * Most ETH a cancel may carry to pay for the message back (retryable submission + L2 gas). Real costs are far below
 * (about 0.0002 ETH); a lying gas quote must not be able to attach more (red team RT3-WEB-01).
 */
export const XCHAIN_MAX_MESSAGE_VALUE_WEI = 10n ** 16n;

type DeploymentLookup = Parameters<typeof xchainDeployment>[1];

/**
 * The intent's endpoints come from a transaction receipt read over RPC. They are trusted only when they are the
 * endpoints in the Omega deployments file for their chains and the two chains are the one route (red team RT3-WEB-01:
 * a forged `IntentOpened` log could otherwise name any contract as `dstEndpoint`, and the review called it "verified").
 */
function intentEndpointsPinned(it: XChainIntent, lookup?: DeploymentLookup): { src: boolean; dst: boolean } {
  const s = xchainDeployment(Number(it.srcChainId), lookup);
  const d = xchainDeployment(Number(it.dstChainId), lookup);
  const route = !!s && !!d && s.peerChainId === d.chainId && d.peerChainId === s.chainId;
  return { src: route && lc(s!.endpoint) === lc(it.srcEndpoint), dst: route && lc(d!.endpoint) === lc(it.dstEndpoint) };
}

/** Full refund on the source chain after the grace period (no message needed). Anyone may send it. */
export function planXChainRefund(it: XChainIntent, from: Addr, now = Date.now(), lookup?: DeploymentLookup): BridgeStep {
  const c = buildXChainRefund(it);
  const tx: BuiltTx = { chainId: c.chainId, to: lc(c.to), data: c.data, value: 0n };
  const d = decodeCalldata(tx.to, tx.data, 0n);
  const total = it.inputAmount + it.feeAmount;
  const pinned = intentEndpointsPinned(it, lookup);
  const checks: ReviewCheck[] = [
    { label: 'Calls the Omega bridge contract from the deployments file that holds the transfer', ok: tx.to === lc(it.srcEndpoint) && pinned.src, detail: tx.to },
    { label: 'Function is refund of this transfer', ok: d.args.xchain === 'refund', detail: String(d.args.intentId ?? 'not decoded') },
    { label: 'Pays the full amount back to the sender', ok: true, detail: `${total} base units to ${it.depositor}` },
  ];
  return { id: 'xchain_refund', kind: 'bridge', title: 'Take your full refund', tx, checks, analysis: analyzeTransaction({ from, to: tx.to, data: tx.data }, { chainId: tx.chainId, now, ...(pinned.src ? { contractInfo: contractInfo(lc(it.srcEndpoint)) } : {}) }), material: material(tx, from, `${tx.chainId}:${/^0x0{40}$/.test(it.inputAsset) ? 'native' : it.inputAsset}`, total, { recipient: lc(it.depositor) }) };
}

/** Close an unfilled transfer on the destination chain after its deadline; the source then refunds in full. */
export function planXChainCancel(it: XChainIntent, from: Addr, gas: RetryableGas | undefined, now = Date.now(), lookup?: DeploymentLookup): BridgeStep {
  const c = buildXChainCancel(it, gas);
  const tx: BuiltTx = { chainId: c.chainId, to: lc(c.to), data: c.data, value: c.value };
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const total = it.inputAmount + it.feeAmount;
  const pinned = intentEndpointsPinned(it, lookup);
  const checks: ReviewCheck[] = [
    { label: `Calls the Omega bridge contract on ${chainLabel(tx.chainId)} from the deployments file`, ok: tx.to === lc(it.dstEndpoint) && pinned.dst && pinned.src, detail: tx.to },
    { label: 'The deadline has passed', ok: BigInt(Math.floor(now / 1000)) > it.fillDeadline, detail: `unix ${it.fillDeadline}` },
    { label: 'The refund goes back to the sender', ok: d.recipient === lc(it.depositor), detail: d.recipient ?? 'not decoded' },
    { label: gas ? 'ETH sent pays only the message back (at most 0.01 ETH)' : 'Sends no ETH', ok: gas ? tx.value === gas.maxSubmissionCost + gas.gasLimit * gas.maxFeePerGas && tx.value <= XCHAIN_MAX_MESSAGE_VALUE_WEI : tx.value === 0n, detail: `${tx.value} wei` },
  ];
  return { id: 'xchain_cancel', kind: 'bridge', title: `Close the unfilled transfer on ${chainLabel(tx.chainId)}`, tx, checks, analysis: analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, ...(pinned.dst ? { contractInfo: contractInfo(lc(it.dstEndpoint)) } : {}) }), material: material(tx, from, `${it.srcChainId}:${/^0x0{40}$/.test(it.inputAsset) ? 'native' : it.inputAsset}`, total, { destinationChainId: Number(it.srcChainId), recipient: lc(it.depositor) }) };
}

// ------------------------------------------------------------------------------------------------ tracking
export interface TrackedXChain {
  originChainId: number;
  endpoint: Addr;
  txHash: `0x${string}`;
  at: number;
}

// ------------------------------------------------------------------------------------------------ route row
export interface XChainRouteQuote {
  src: XChainDeployment;
  peer: Addr;
  asset: string;
  input: Addr | null;
  output: Addr | null;
  amount: bigint;
  bps: number;
  marginBps: number;
  outputAmount: bigint;
  fee: bigint;
}

const SOON_TEXT = 'Launching soon: Omega’s own bridge is built and tested and opens once its contracts are live on both chains.';

/**
 * The "Omega bridge" row of the route comparison. Never throws. `soon` while no endpoint is in the deployments file
 * (nothing is built then); live reads decide the rest. `rc` reads the SOURCE chain only.
 */
export async function quoteOmegaRoute(
  r: { originChainId: number; destinationChainId: number; asset: string; amount: bigint; marginBps: number },
  o: { src: XChainDeployment | null; rc?: Pick<ReadClient, 'client'> },
): Promise<import('./partnerBridge.ts').RouteRow> {
  const base = { id: 'omega' as const, name: 'Omega bridge', trustModel: XCHAIN_TRUST.model, trustText: XCHAIN_TRUST.plain, eta: 'n/a', receive: null, fee: null, feeText: 'n/a', omegaFee: null };
  if (!o.src || !o.rc) return { ...base, status: 'soon', reason: SOON_TEXT };
  if (o.src.peerChainId !== r.destinationChainId) return { ...base, status: 'unavailable', reason: 'The Omega bridge connects Robinhood Chain and Ethereum only.' };
  const pair = xchainAssetPair(r.originChainId, r.destinationChainId, r.asset);
  if (!pair) return { ...base, status: 'unavailable', reason: `The Omega bridge does not move ${r.asset} yet (ETH and WETH only).` };
  try {
    const live = await readXChainLive(o.rc, o.src.endpoint as Addr, pair.input, r.amount);
    const why = xchainBlocker(live, r.amount);
    if (why) return { ...base, status: 'unavailable', reason: why };
    const q = xchainOutput(r.amount, live.bps, r.marginBps);
    const fromChild = r.originChainId === 4663;
    return {
      ...base,
      eta: 'usually minutes once a relayer takes it (deadline: 1 hour)',
      receive: q.output,
      fee: q.fee + q.margin,
      omegaFee: q.fee,
      feeText: `Relayer margin you offer (${(r.marginBps / 100).toFixed(2)}%), plus ${live.bps > 0 ? `the Omega fee (${(live.bps / 100).toFixed(2)}%, charged only on delivery)` : 'no Omega fee yet'}. Plus gas on ${fromChild ? 'Robinhood Chain' : 'Ethereum'}. A relayer must accept this price; if nobody does in 1 hour, you get everything back, fee included.`,
      status: 'ok',
      xchain: { src: o.src, peer: live.peer!, asset: r.asset, input: pair.input, output: pair.output, amount: r.amount, bps: live.bps, marginBps: r.marginBps, outputAmount: q.output, fee: q.fee },
    };
  } catch (e) {
    return { ...base, status: 'unavailable', reason: `Could not read the Omega bridge contract: ${((e as Error).message ?? String(e)).slice(0, 200)}` };
  }
}
