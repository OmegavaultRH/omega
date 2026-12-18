/**
 * Omega's own cross-chain transfers (contracts/src/xchain, docs/xchain.md, docs/adr/ADR-004-cross-chain.md):
 * build, decode, identify and track the calls of OmegaXChainEndpointL2 (Robinhood Chain 4663) and
 * OmegaXChainEndpointL1 (Ethereum). Nothing here signs or sends.
 *
 *   user      open(p)                         source chain: escrow + Omega fee (BRIDGE_XCHAIN), names what the
 *                                             recipient must get on the other chain and a fill deadline
 *   relayer   fill(intent, repayTo, t)        destination: pays the recipient from its own funds, sends FILLED back
 *   anyone    cancelExpired(intent, t)        destination, after the deadline: sends CANCELLED back (full refund)
 *   anyone    refund(intentId)                source, after deadline + grace: refund without any message
 *   (rollup)  receiveMessage(nonce, payload)  source: only from the peer endpoint through canonical messaging
 *
 * The verified messages travel through the rollup's own contracts: Ethereum → Robinhood Chain by retryable ticket
 * (minutes), Robinhood Chain → Ethereum by ArbSys + Outbox after the challenge period (about 6.4 days on 4663).
 * There is no Omega-held reserve and no Omega signer: see the ADR. Both legs are public.
 */
import { decodeAbiParameters, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, parseAbi, toHex, type Hex, type Log } from 'viem';
import { formatFeeBps } from '@omega/domain/fees';
import { omegaDeployment } from './deployments.ts';
import { canonicalBridgeDeployment, INBOX_ABI, RETRYABLE_BUFFERS, type BuiltCall } from './canonicalBridge.ts';
import type { ReadClient } from './read.ts';

type Addr = `0x${string}`;
const ZERO = '0x0000000000000000000000000000000000000000' as const;

// ------------------------------------------------------------------------------------------------ constants
export const XCHAIN_FEE_PRODUCT = 'BRIDGE_XCHAIN' as const;
export const XCHAIN_INTENT_DOMAIN = keccak256(toHex('OMEGA_XCHAIN_INTENT_V0'));
export const XCHAIN_MESSAGE_DOMAIN = keccak256(toHex('OMEGA_XCHAIN_V0'));
export const XCHAIN_MSG_FILLED = 1;
export const XCHAIN_MSG_CANCELLED = 2;
/** Contract bounds (OmegaXChainEndpoint). */
export const XCHAIN_MIN_FILL_WINDOW_SECONDS = 5 * 60;
export const XCHAIN_MAX_FILL_WINDOW_SECONDS = 24 * 3600;
export const XCHAIN_MIN_REFUND_GRACE_SECONDS = 8 * 86_400;
/** What the apps offer by default: a fill deadline one hour after opening. */
export const XCHAIN_DEFAULT_FILL_WINDOW_SECONDS = 3600;
export const XCHAIN_OPEN_DEADLINE_SECONDS = 20 * 60;
/** Gas for receiveMessage on Robinhood Chain when delivered by retryable (measured ~90k with a payout; margin added). */
export const XCHAIN_RETRYABLE_GAS_LIMIT = 300_000n;
/** receiveMessage(uint256,bytes) calldata length with the 96-byte payload. */
export const XCHAIN_MESSAGE_CALLDATA_BYTES = 4 + 32 + 32 + 32 + 96;

/** The one route: Robinhood Chain (child) ↔ its parent chain. */
export const XCHAIN_ROUTES: readonly { child: number; parent: number }[] = [{ child: 4663, parent: 1 }];

// ------------------------------------------------------------------------------------------------ ABI
const INTENT_TUPLE =
  '(uint256 srcChainId, address srcEndpoint, uint256 dstChainId, address dstEndpoint, uint256 nonce, address depositor, address inputAsset, uint256 inputAmount, uint256 feeAmount, address outputAsset, uint256 outputAmount, address recipient, uint64 fillDeadline)';
const OPEN_TUPLE = '(address inputAsset, uint256 amount, address outputAsset, uint256 outputAmount, address recipient, uint64 fillDeadline, uint16 maxFeeBps, uint64 deadline)';

export const OMEGA_XCHAIN_ENDPOINT_ABI = parseAbi([
  `function open(${OPEN_TUPLE} p) payable returns (bytes32 id)`,
  `function fill(${INTENT_TUPLE} it, address repayTo, bytes transport) payable returns (bytes32 id)`,
  `function cancelExpired(${INTENT_TUPLE} it, bytes transport) payable returns (bytes32 id)`,
  'function refund(bytes32 intentId)',
  'function resendMessage(bytes32 intentId, bytes transport) payable',
  'function receiveMessage(uint256 srcNonce, bytes payload)',
  'function claim(address asset, address to)',
  'function flushFees(address asset)',
  'function quoteFee(uint256 amount) view returns (uint256 fee, uint16 bps, uint256 net)',
  'function messageValue(bytes transport) view returns (uint256)',
  'function availableIntake(address asset) view returns (uint256 perIntent, uint256 window)',
  `function intentIdOf(${INTENT_TUPLE} it) pure returns (bytes32)`,
  'function escrows(bytes32 intentId) view returns (uint8 status, address depositor, address asset, uint64 refundableAt, uint128 amount, uint128 fee)',
  'function fills(bytes32 intentId) view returns (uint8 status, address filler, uint64 at, address repayTo)',
  'function owed(address account, address asset) view returns (uint256)',
  'function feesAccrued(address asset) view returns (uint256)',
  'function totalEscrowed(address asset) view returns (uint256)',
  'function limits(address asset) view returns (uint128 perIntent, uint128 perWindow)',
  'function peer() view returns (address)',
  'function pendingPeer() view returns (address)',
  'function pendingPeerEta() view returns (uint64)',
  'function paused() view returns (bool)',
  'function owner() view returns (address)',
  'function guardian() view returns (address)',
  'function PEER_CHAIN_ID() view returns (uint256)',
  'function REFUND_GRACE() view returns (uint64)',
  'function CONFIG_DELAY() view returns (uint64)',
  'function FEE_CONFIG() view returns (address)',
  'function FEE_SINK() view returns (address)',
  'function FEE_PRODUCT() view returns (bytes32)',
  'function MAX_FEE_BPS() view returns (uint16)',
  `event IntentOpened(bytes32 indexed intentId, address indexed depositor, uint256 indexed dstChainId, ${INTENT_TUPLE} intent)`,
  'event IntentFilled(bytes32 indexed intentId, address indexed filler, address indexed recipient, address repayTo, address outputAsset, uint256 outputAmount)',
  'event IntentCancelled(bytes32 indexed intentId, address indexed caller)',
  'event IntentReleased(bytes32 indexed intentId, address indexed repayTo, address asset, uint256 amount, uint256 fee)',
  'event IntentRefunded(bytes32 indexed intentId, address indexed depositor, address asset, uint256 amount, bool viaMessage)',
  'event MessageSent(bytes32 indexed messageId, uint256 nonce, uint8 kind, bytes32 indexed intentId, address repayTo)',
  'event MessageExecuted(bytes32 indexed messageId, uint8 kind, bytes32 indexed intentId, bool applied)',
  'event Credited(address indexed account, address indexed asset, uint256 amount)',
]);

// ------------------------------------------------------------------------------------------------ types
export interface XChainIntent {
  srcChainId: bigint;
  srcEndpoint: Addr;
  dstChainId: bigint;
  dstEndpoint: Addr;
  nonce: bigint;
  depositor: Addr;
  inputAsset: Addr;
  inputAmount: bigint;
  feeAmount: bigint;
  outputAsset: Addr;
  outputAmount: bigint;
  recipient: Addr;
  fillDeadline: bigint;
}

export interface XChainOpenParams {
  /** null = ETH. */
  inputAsset: Addr | null;
  /** Gross: escrow + Omega fee. */
  amount: bigint;
  outputAsset: Addr | null;
  outputAmount: bigint;
  recipient: Addr;
  fillDeadline: bigint;
  maxFeeBps: number;
  deadline: bigint;
}

export interface XChainDeployment {
  chainId: number;
  endpoint: Addr;
  peerChainId: number;
}

// ------------------------------------------------------------------------------------------------ deployments
/** Deployment-file keys written by DeployOmegaXChain (OmegaXChainDeployBase._writeXChain). */
export const XCHAIN_DEPLOYMENT_KEYS: Readonly<Record<number, string>> = { 4663: 'xchainEndpoint', 1: 'l1XChainEndpoint' };

/** The endpoint on `chainId`, or undefined while it is not deployed (apps then offer nothing to sign). */
export function xchainDeployment(chainId: number, lookup: (chainId: number, key: string) => Addr | undefined = omegaDeployment as never): XChainDeployment | undefined {
  const key = XCHAIN_DEPLOYMENT_KEYS[chainId];
  if (!key) return undefined;
  const endpoint = lookup(chainId, key);
  if (!endpoint) return undefined;
  const route = XCHAIN_ROUTES.find((r) => r.child === chainId || r.parent === chainId)!;
  return { chainId, endpoint: getAddress(endpoint), peerChainId: route.child === chainId ? route.parent : route.child };
}

/** True only when BOTH sides of the route are deployed (a transfer needs an endpoint on each chain). */
export function xchainRouteLive(srcChainId: number, dstChainId: number, lookup?: (chainId: number, key: string) => Addr | undefined): boolean {
  const a = xchainDeployment(srcChainId, lookup);
  const b = xchainDeployment(dstChainId, lookup);
  return !!a && !!b && a.peerChainId === dstChainId;
}

// ------------------------------------------------------------------------------------------------ ids
const INTENT_COMPONENTS = [
  { name: 'srcChainId', type: 'uint256' },
  { name: 'srcEndpoint', type: 'address' },
  { name: 'dstChainId', type: 'uint256' },
  { name: 'dstEndpoint', type: 'address' },
  { name: 'nonce', type: 'uint256' },
  { name: 'depositor', type: 'address' },
  { name: 'inputAsset', type: 'address' },
  { name: 'inputAmount', type: 'uint256' },
  { name: 'feeAmount', type: 'uint256' },
  { name: 'outputAsset', type: 'address' },
  { name: 'outputAmount', type: 'uint256' },
  { name: 'recipient', type: 'address' },
  { name: 'fillDeadline', type: 'uint64' },
] as const;

/** keccak256(abi.encode(INTENT_DOMAIN, intent)), as XChain.intentId. */
export function xchainIntentId(it: XChainIntent): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'tuple', components: INTENT_COMPONENTS }], [XCHAIN_INTENT_DOMAIN, it]));
}

/** ADR-004 §6 message id, as XChain.messageId. */
export function xchainMessageId(p: { srcChainId: bigint; srcContract: Addr; dstChainId: bigint; dstContract: Addr; srcNonce: bigint; payloadHash: Hex }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [XCHAIN_MESSAGE_DOMAIN, p.srcChainId, p.srcContract, p.dstChainId, p.dstContract, p.srcNonce, p.payloadHash],
    ),
  );
}

export function xchainPayload(kind: number, intentId: Hex, repayTo: Addr = ZERO): Hex {
  return encodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }], [kind, intentId, repayTo]);
}

// ------------------------------------------------------------------------------------------------ fees and quotes
/** The fee open() computes: amount × bps / 10 000 (floor). */
export function xchainFee(amount: bigint, bps: number): { fee: bigint; net: bigint } {
  if (!Number.isInteger(bps) || bps < 0 || bps > 100) throw new Error('fee must be between 0 and 1%');
  const fee = (amount * BigInt(bps)) / 10_000n;
  return { fee, net: amount - fee };
}

export interface RetryableGas {
  maxSubmissionCost: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
}

/** `transport` of the Ethereum endpoint: abi.encode(maxSubmissionCost, gasLimit, maxFeePerGas). */
export function encodeXChainL1Transport(g: RetryableGas): Hex {
  if (g.maxSubmissionCost <= 0n || g.gasLimit < 100_000n || g.maxFeePerGas <= 1n) throw new Error('retryable gas must be a real estimate (gas limit ≥ 100000)');
  return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas]);
}

export function xchainTransport(dstChainId: number, g?: RetryableGas): { transport: Hex; value: bigint } {
  if (dstChainId === 1 || dstChainId === 11155111) {
    if (!g) throw new Error('a fill or cancel on Ethereum needs retryable gas for the message back');
    return { transport: encodeXChainL1Transport(g), value: g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas };
  }
  return { transport: '0x', value: 0n };
}

/** Retryable gas for the message an Ethereum fill / cancel sends to Robinhood Chain (read-only). */
export async function quoteXChainRetryableGas(l1: ReadClient, l2: ReadClient, l2ChainId = 4663): Promise<RetryableGas> {
  const d = canonicalBridgeDeployment(l2ChainId);
  if (!d) throw new Error(`no verified canonical bridge for chain ${l2ChainId}`);
  const blk = await l1.client.getBlock();
  const sub = (await l1.client.readContract({ address: d.l1.inbox, abi: INBOX_ABI, functionName: 'calculateRetryableSubmissionFee', args: [BigInt(XCHAIN_MESSAGE_CALLDATA_BYTES), blk.baseFeePerGas ?? 0n] })) as bigint;
  const price = await l2.client.getGasPrice();
  const up = (v: bigint, pct: bigint) => v + (v * pct) / 100n;
  return { maxSubmissionCost: up(sub, RETRYABLE_BUFFERS.submissionPct) || 1n, gasLimit: XCHAIN_RETRYABLE_GAS_LIMIT, maxFeePerGas: up(price, RETRYABLE_BUFFERS.feePerGasPct) };
}

/** Plain-language time until the relayer is repaid / the refund arrives, by direction. */
export function xchainTiming(srcChainId: number): { fill: string; verifiedBack: string; refund: string } {
  const fromChild = srcChainId === 4663 || srcChainId === 46630;
  return {
    fill: 'usually within minutes, if a relayer takes it before the deadline',
    verifiedBack: fromChild ? 'about 10 minutes (Ethereum → Robinhood Chain message)' : 'about 6.4 days (Robinhood Chain → Ethereum message, after the safety period)',
    refund: fromChild
      ? 'if nobody fills by the deadline: a cancel on Ethereum, then about 10 minutes; at the latest after the grace period'
      : 'if nobody fills by the deadline: a cancel on Robinhood Chain, then about 6.4 days; or after the grace period without any message',
  };
}

// ------------------------------------------------------------------------------------------------ builders
const asAsset = (a: Addr | null) => (a ? getAddress(a) : ZERO);
const need = (a: Addr | undefined, what: string) => {
  if (!a) throw new Error(`${what} is not deployed yet`);
  return getAddress(a);
};

/** open() on the source endpoint. ETH: value = amount. ERC-20: approve exactly `amount` first (buildXChainApproval). */
export function buildXChainOpen(chainId: number, endpoint: Addr | undefined, p: XChainOpenParams, now = BigInt(Math.floor(Date.now() / 1000))): BuiltCall & { description: string } {
  const to = need(endpoint, 'The Omega bridge contract');
  if (p.amount <= 0n || p.outputAmount <= 0n) throw new Error('amounts must be above zero');
  if (!Number.isInteger(p.maxFeeBps) || p.maxFeeBps < 0 || p.maxFeeBps > 100) throw new Error('fee must be between 0 and 1%');
  if (p.fillDeadline < now + BigInt(XCHAIN_MIN_FILL_WINDOW_SECONDS) || p.fillDeadline > now + BigInt(XCHAIN_MAX_FILL_WINDOW_SECONDS)) throw new Error('fill deadline must be between 5 minutes and 24 hours from now');
  if (getAddress(p.recipient) === ZERO) throw new Error('recipient is the zero address');
  const data = encodeFunctionData({
    abi: OMEGA_XCHAIN_ENDPOINT_ABI,
    functionName: 'open',
    args: [{ inputAsset: asAsset(p.inputAsset), amount: p.amount, outputAsset: asAsset(p.outputAsset), outputAmount: p.outputAmount, recipient: getAddress(p.recipient), fillDeadline: p.fillDeadline, maxFeeBps: p.maxFeeBps, deadline: p.deadline }],
  });
  return { chainId, to, data, value: p.inputAsset ? 0n : p.amount, description: `Omega bridge: escrow ${p.amount} (Omega fee up to ${formatFeeBps(p.maxFeeBps)}, charged only on delivery) for ${p.outputAmount} to ${getAddress(p.recipient)}` };
}

/** Exact-amount approval of the endpoint (never unlimited). */
export function buildXChainApproval(chainId: number, token: Addr, endpoint: Addr, amount: bigint): BuiltCall {
  return { chainId, to: getAddress(token), data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress(endpoint), amount] }), value: 0n };
}

export function buildXChainFill(it: XChainIntent, repayTo: Addr, g?: RetryableGas): BuiltCall {
  const { transport, value } = xchainTransport(Number(it.dstChainId), g);
  const data = encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'fill', args: [it, getAddress(repayTo), transport] });
  return { chainId: Number(it.dstChainId), to: getAddress(it.dstEndpoint), data, value: value + (it.outputAsset === ZERO ? it.outputAmount : 0n) };
}

export function buildXChainCancel(it: XChainIntent, g?: RetryableGas): BuiltCall {
  const { transport, value } = xchainTransport(Number(it.dstChainId), g);
  const data = encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'cancelExpired', args: [it, transport] });
  return { chainId: Number(it.dstChainId), to: getAddress(it.dstEndpoint), data, value };
}

/**
 * resendMessage() on the DESTINATION endpoint: sends the recorded outcome (FILLED or CANCELLED) to the source again,
 * e.g. when an Ethereum → Robinhood Chain retryable expired or was cancelled by its beneficiary (RT3-X-01). Anyone may
 * call; it never pays twice. On Ethereum it needs retryable gas like fill / cancel.
 */
export function buildXChainResend(it: XChainIntent, g?: RetryableGas): BuiltCall {
  const { transport, value } = xchainTransport(Number(it.dstChainId), g);
  const data = encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'resendMessage', args: [xchainIntentId(it), transport] });
  return { chainId: Number(it.dstChainId), to: getAddress(it.dstEndpoint), data, value };
}

export function buildXChainRefund(it: XChainIntent): BuiltCall {
  return { chainId: Number(it.srcChainId), to: getAddress(it.srcEndpoint), data: encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'refund', args: [xchainIntentId(it)] }), value: 0n };
}

export function buildXChainClaim(chainId: number, endpoint: Addr, asset: Addr | null, to: Addr): BuiltCall {
  return { chainId, to: getAddress(endpoint), data: encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'claim', args: [asAsset(asset), getAddress(to)] }), value: 0n };
}

// ------------------------------------------------------------------------------------------------ decoding
export type DecodedXChainCall =
  | { fn: 'open'; inputAsset: Addr; amount: bigint; outputAsset: Addr; outputAmount: bigint; recipient: Addr; fillDeadline: bigint; maxFeeBps: number; deadline: bigint }
  | { fn: 'fill'; intent: XChainIntent; intentId: Hex; repayTo: Addr; transport: Hex }
  | { fn: 'cancelExpired'; intent: XChainIntent; intentId: Hex; transport: Hex }
  | { fn: 'refund'; intentId: Hex }
  | { fn: 'resendMessage'; intentId: Hex; transport: Hex }
  | { fn: 'claim'; asset: Addr; to: Addr }
  | { fn: 'flushFees'; asset: Addr }
  | { fn: 'receiveMessage'; srcNonce: bigint; kind: number; intentId: Hex; repayTo: Addr };

const lc = (a: string) => a.toLowerCase() as Addr;
const normIntent = (x: any): XChainIntent => ({
  srcChainId: x.srcChainId,
  srcEndpoint: lc(x.srcEndpoint),
  dstChainId: x.dstChainId,
  dstEndpoint: lc(x.dstEndpoint),
  nonce: x.nonce,
  depositor: lc(x.depositor),
  inputAsset: lc(x.inputAsset),
  inputAmount: x.inputAmount,
  feeAmount: x.feeAmount,
  outputAsset: lc(x.outputAsset),
  outputAmount: x.outputAmount,
  recipient: lc(x.recipient),
  fillDeadline: BigInt(x.fillDeadline),
});

/** Decode an endpoint call by its exact selector. null when `data` is not one. */
export function decodeXChainCall(data: Hex): DecodedXChainCall | null {
  let d: { functionName: string; args?: readonly unknown[] };
  try {
    d = decodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, data }) as typeof d;
  } catch {
    return null;
  }
  const a = (d.args ?? []) as readonly any[];
  switch (d.functionName) {
    case 'open': {
      const p = a[0];
      return { fn: 'open', inputAsset: lc(p.inputAsset), amount: p.amount, outputAsset: lc(p.outputAsset), outputAmount: p.outputAmount, recipient: lc(p.recipient), fillDeadline: BigInt(p.fillDeadline), maxFeeBps: Number(p.maxFeeBps), deadline: BigInt(p.deadline) };
    }
    case 'fill': {
      const intent = normIntent(a[0]);
      return { fn: 'fill', intent, intentId: xchainIntentId(intent), repayTo: lc(a[1]), transport: a[2] };
    }
    case 'cancelExpired': {
      const intent = normIntent(a[0]);
      return { fn: 'cancelExpired', intent, intentId: xchainIntentId(intent), transport: a[1] };
    }
    case 'refund':
      return { fn: 'refund', intentId: a[0] };
    case 'resendMessage':
      return { fn: 'resendMessage', intentId: a[0], transport: a[1] };
    case 'claim':
      return { fn: 'claim', asset: lc(a[0]), to: lc(a[1]) };
    case 'flushFees':
      return { fn: 'flushFees', asset: lc(a[0]) };
    case 'receiveMessage': {
      try {
        const [kind, intentId, repayTo] = decodeAbiPayload(a[1]);
        return { fn: 'receiveMessage', srcNonce: a[0], kind, intentId, repayTo };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function decodeAbiPayload(p: Hex): [number, Hex, Addr] {
  const d = decodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }], p);
  return [Number(d[0]), d[1], lc(d[2])];
}

/** The intent(s) an open() transaction created, from its receipt logs (only from `endpoint`). */
export function xchainIntentsFromLogs(logs: readonly Pick<Log, 'address' | 'data' | 'topics'>[], endpoint: Addr): { intentId: Hex; intent: XChainIntent }[] {
  const out: { intentId: Hex; intent: XChainIntent }[] = [];
  for (const l of logs) {
    if (l.address.toLowerCase() !== endpoint.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (e.eventName !== 'IntentOpened') continue;
      const intent = normIntent((e.args as any).intent);
      const id = xchainIntentId(intent);
      if (id !== (e.args as any).intentId) continue; // never trust an id the log claims without recomputing it
      out.push({ intentId: id, intent });
    } catch {
      /* not ours */
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ status (ADR-004 §8)
export const ESCROW_STATUS = ['none', 'open', 'released', 'refunded'] as const;
export const FILL_STATUS = ['none', 'filled', 'cancelled'] as const;
export type EscrowStatus = (typeof ESCROW_STATUS)[number];
export type FillStatus = (typeof FILL_STATUS)[number];

export interface XChainEscrowView {
  status: EscrowStatus;
  depositor: Addr;
  asset: Addr;
  refundableAt: bigint;
  amount: bigint;
  fee: bigint;
}

export async function readXChainEscrow(rc: ReadClient, endpoint: Addr, intentId: Hex): Promise<XChainEscrowView> {
  const r = (await rc.client.readContract({ address: getAddress(endpoint), abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'escrows', args: [intentId] })) as readonly [number, Addr, Addr, bigint, bigint, bigint];
  return { status: ESCROW_STATUS[r[0]] ?? 'none', depositor: lc(r[1]), asset: lc(r[2]), refundableAt: BigInt(r[3]), amount: r[4], fee: r[5] };
}

export async function readXChainFill(rc: ReadClient, endpoint: Addr, intentId: Hex): Promise<{ status: FillStatus; filler: Addr; at: bigint; repayTo: Addr }> {
  const r = (await rc.client.readContract({ address: getAddress(endpoint), abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'fills', args: [intentId] })) as readonly [number, Addr, bigint, Addr];
  return { status: FILL_STATUS[r[0]] ?? 'none', filler: lc(r[1]), at: BigInt(r[2]), repayTo: lc(r[3]) };
}

export async function readXChainQuote(rc: ReadClient, endpoint: Addr, amount: bigint): Promise<{ fee: bigint; bps: number; net: bigint }> {
  const r = (await rc.client.readContract({ address: getAddress(endpoint), abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'quoteFee', args: [amount] })) as readonly [bigint, number, bigint];
  return { fee: r[0], bps: Number(r[1]), net: r[2] };
}

/**
 * Transfer state for the UI (ADR-004 §8), from the two sides read independently. `null` = that side could not be
 * read (the UI then says "Unknown — do not resend").
 */
export type XChainTransferState =
  | 'waiting_for_fill'
  | 'filled_waiting_for_message'
  | 'delivered'
  | 'cancel_available'
  | 'cancelled_waiting_for_message'
  | 'refund_available'
  | 'refunded'
  | 'unknown';

export function xchainTransferState(escrow: XChainEscrowView | null, fill: { status: FillStatus } | null, fillDeadline: bigint, nowSec: bigint): XChainTransferState {
  if (!escrow || escrow.status === 'none') return 'unknown';
  if (escrow.status === 'released') return 'delivered';
  if (escrow.status === 'refunded') return 'refunded';
  if (nowSec >= escrow.refundableAt) return 'refund_available';
  if (!fill) return 'unknown';
  if (fill.status === 'filled') return 'filled_waiting_for_message';
  if (fill.status === 'cancelled') return 'cancelled_waiting_for_message';
  return nowSec > fillDeadline ? 'cancel_available' : 'waiting_for_fill';
}

export const XCHAIN_STATE_TEXT: Record<XChainTransferState, string> = {
  waiting_for_fill: 'Waiting for a relayer to pay the recipient on the other chain. Your money is held by the Omega bridge contract until then.',
  filled_waiting_for_message: 'The recipient has been paid on the other chain. The relayer gets your escrow once the chains confirm it.',
  delivered: 'Done: the recipient was paid and the confirmation arrived.',
  cancel_available: 'Nobody filled it before the deadline. Close it on the other chain to get a full refund (fee included).',
  cancelled_waiting_for_message: 'Closed on the other chain. Your full refund arrives when the chains confirm it.',
  refund_available: 'The waiting period is over: you can take your full refund now, without any message.',
  refunded: 'Refunded in full to your address, Omega fee included.',
  unknown: 'Unknown: we could not read one of the chains. Do not send it again.',
};
