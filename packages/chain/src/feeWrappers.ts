/**
 * Omega fee wrappers (contracts/src/fees/*.sol, docs/economics/fees.md §8): build, decode and describe the calls that
 * take the Omega fee on bridges, sends, HoodLock locks and vault actions. Nothing here signs or sends.
 *
 *   Robinhood Chain (4663)
 *     OmegaAcrossFeeWrapper.deposit(p, maxFeeBps, deadline)            BRIDGE_ACROSS   → bridge fee sink
 *     OmegaCanonicalWithdrawFeeWrapper.withdrawEth / withdrawErc20     BRIDGE_OFFICIAL → bridge fee sink
 *     OmegaTransferFeeRouter.send / sendStealth                        PUBLIC_SEND / STEALTH_SEND → payments fee sink
 *   Ethereum (1)  — governed by a second OmegaFeeConfig on Ethereum
 *     OmegaL1BridgeFeeWrapper.depositEth / depositErc20 (standard gateway only)   BRIDGE_OFFICIAL → OmegaL1FeeForwarder
 *     OmegaAcrossFeeWrapper (optional, Ethereum instance)                          BRIDGE_ACROSS   → OmegaL1FeeForwarder
 *   No wrapper (a separate transfer in the same wallet confirmation, EIP-5792 `wallet_sendCalls` when supported):
 *     HoodLock lock (HOODLOCK_LOCK), vault creation (VAULT_CREATE), official-bridge deposits of tokens that do not use
 *     the standard gateway (BRIDGE_OFFICIAL). Vault withdrawal (VAULT_WITHDRAW) is a second device-signed transfer.
 *
 * Every wrapper call carries `maxFeeBps` (the rate the user was shown; the call reverts above it) and a `deadline`.
 * Until the wrappers are deployed (no address below), apps charge no Omega fee on these products and say so.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, parseAbi, toHex, type Address, type Hex } from 'viem';
import { formatFeeBps } from '@omega/domain/fees';
import { omegaDeployment } from './deployments.ts';
import { defaultFeeTable, OMEGA_FEE_CONFIG_DEPLOYMENTS, readFeeTable, type FeeProductKey, type FeeTable } from './fees.ts';
import type { ReadClient } from './read.ts';
import { INBOX_ABI, RETRYABLE_BUFFERS } from './canonicalBridge.ts';

type Addr = `0x${string}`;

export const FEE_WRAPPER_DEADLINE_SECONDS = 20 * 60;
const ZERO = '0x0000000000000000000000000000000000000000' as const;

// ------------------------------------------------------------------------------------------------ ABIs
const ACROSS_DEPOSIT_TUPLE =
  '(address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline)';
const RETRYABLE_GAS_TUPLE = '(uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas)';

export const OMEGA_ACROSS_FEE_WRAPPER_ABI = parseAbi([
  `function deposit(${ACROSS_DEPOSIT_TUPLE} p, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 net)`,
  'function quoteFee(uint256 amount) view returns (uint256 fee, uint16 bps, uint256 net)',
  'function SPOKE_POOL() view returns (address)',
  'function WRAPPED_NATIVE() view returns (address)',
  'function FEE_CONFIG() view returns (address)',
  'function FEE_SINK() view returns (address)',
  'event AcrossDepositViaOmega(address indexed depositor, address indexed recipient, uint256 indexed destinationChainId, address inputToken, uint256 grossAmount, uint256 depositedAmount, uint256 outputAmount)',
]);

export const OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI = parseAbi([
  'function withdrawEth(address l1Recipient, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 net)',
  'function withdrawErc20(address l1Token, uint256 amount, address l1Recipient, uint16 maxFeeBps, uint64 deadline) returns (uint256 net)',
  'function quoteFee(uint256 amount) view returns (uint256 fee, uint16 bps, uint256 net)',
  'function GATEWAY_ROUTER() view returns (address)',
  'event CanonicalWithdrawalViaOmega(address indexed from, address indexed l1Recipient, address indexed l1Token, address l2Token, uint256 grossAmount, uint256 bridgedAmount)',
]);

export const OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI = parseAbi([
  `function depositEth(address l2Recipient, uint256 amount, ${RETRYABLE_GAS_TUPLE} g, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 ticketId)`,
  `function depositErc20(address l1Token, uint256 amount, address l2Recipient, ${RETRYABLE_GAS_TUPLE} g, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 net)`,
  'function quoteFee(uint256 amount) view returns (uint256 fee, uint16 bps, uint256 net)',
  'function STANDARD_GATEWAY() view returns (address)',
  'event CanonicalDepositViaOmega(address indexed from, address indexed l2Recipient, address indexed l1Token, uint256 grossAmount, uint256 bridgedAmount, uint256 ticketId)',
]);

export const OMEGA_L1_FEE_FORWARDER_ABI = parseAbi([
  'function flushEth(uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) payable returns (uint256 ticketId)',
  'function flushToken(address token, uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) payable',
  'function unwrapWeth()',
  'function L2_FEE_SINK() view returns (address)',
]);

export const OMEGA_TRANSFER_FEE_ROUTER_ABI = parseAbi([
  'function send(address asset, uint256 amount, address to, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 delivered)',
  'function sendStealth(address asset, uint256 amount, address stealthAddress, bytes ephemeralPubKey, uint8 viewTag, bool announceAsset, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 delivered)',
  'function quoteFee(bytes32 product, uint256 amount) view returns (uint256 fee, uint16 bps, uint256 net)',
  'function ANNOUNCER() view returns (address)',
  'event SentViaOmega(bytes32 indexed product, address indexed from, address indexed to, address asset, uint256 grossAmount, uint256 delivered)',
]);

export const OMEGA_FEE_TAKEN_EVENT_ABI = parseAbi(['event OmegaFeeTaken(bytes32 indexed product, address indexed payer, address indexed asset, uint256 grossAmount, uint256 fee, uint16 bps)']);

// ------------------------------------------------------------------------------------------------ deployments
export interface FeeWrapperDeployment {
  /** OmegaFeeConfig that governs these wrappers (4663: the main table; 1: the Ethereum table). */
  feeConfig?: Addr;
  acrossWrapper?: Addr;
  /** 4663 only. */
  canonicalWithdrawWrapper?: Addr;
  transferRouter?: Addr;
  bridgeFeeSink?: Addr;
  paymentsFeeSink?: Addr;
  /** OmegaUniversalSwapAdapter (4663), the OmegaSwapRouter on Base (8453): takes SWAP_STANDARD / SWAP_STABLE inside the swap. */
  universalSwapAdapter?: Addr;
  /** Ethereum only. */
  l1BridgeWrapper?: Addr;
  l1FeeForwarder?: Addr;
}

/**
 * Keys in the deployment file written by the deploy scripts (contracts/script/deploy, `_writeDeployment`):
 * 4663: feeConfig, acrossFeeWrapper, canonicalWithdrawFeeWrapper, transferFeeRouter, bridgeFeeSink, paymentsFeeSink;
 * Ethereum: l1FeeConfig, l1BridgeFeeWrapper, l1FeeForwarder, l1AcrossFeeWrapper.
 */
function fromDeployments(chainId: number): FeeWrapperDeployment {
  const g = (k: string) => omegaDeployment(chainId, k) as Addr | undefined;
  const e: Record<string, Addr | undefined> =
    chainId === 1
      ? { feeConfig: g('l1FeeConfig'), acrossWrapper: g('l1AcrossFeeWrapper'), l1BridgeWrapper: g('l1BridgeFeeWrapper'), l1FeeForwarder: g('l1FeeForwarder') }
      : chainId === 8453
        ? // Base (contracts/script/deploy/DeployOmegaBase.s.sol): the fee table and payments sink; swaps are charged by the
          // OmegaSwapRouter (there is no core universal adapter on Base).
          { feeConfig: g('feeConfig'), paymentsFeeSink: g('paymentsFeeSink'), universalSwapAdapter: g('swapRouter') }
        : { feeConfig: g('feeConfig'), acrossWrapper: g('acrossFeeWrapper'), canonicalWithdrawWrapper: g('canonicalWithdrawFeeWrapper'), transferRouter: g('transferFeeRouter'), bridgeFeeSink: g('bridgeFeeSink'), paymentsFeeSink: g('paymentsFeeSink'), universalSwapAdapter: g('universalSwapAdapter') };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => !!v)) as FeeWrapperDeployment;
}

/** Deployed fee wrappers per chain. Empty until the contracts are deployed: apps then charge no Omega fee on these. */
export const OMEGA_FEE_WRAPPER_DEPLOYMENTS: Readonly<Record<number, FeeWrapperDeployment>> = { 4663: fromDeployments(4663), 1: fromDeployments(1), 8453: fromDeployments(8453) };

export function feeWrapperDeployment(chainId: number): FeeWrapperDeployment {
  return OMEGA_FEE_WRAPPER_DEPLOYMENTS[chainId] ?? {};
}

/** Where a client-layer fee (separate transfer) is paid on a chain: payments sink (4663) or the L1 forwarder. */
export function directFeeSink(chainId: number, product: FeeProductKey, d: FeeWrapperDeployment = feeWrapperDeployment(chainId)): Addr | undefined {
  if (chainId === 1) return d.l1FeeForwarder;
  if (product === 'BRIDGE_OFFICIAL' || product === 'BRIDGE_ACROSS') return d.bridgeFeeSink;
  return d.paymentsFeeSink;
}

// ------------------------------------------------------------------------------------------------ quoting and disclosure
/** fee = floor(amount × bps / 10000), as the wrappers compute it. */
export function wrapperFee(amount: bigint, bps: number): { fee: bigint; net: bigint } {
  if (!Number.isInteger(bps) || bps < 0 || bps > 100) throw new Error('Omega fees are 0..100 bps');
  if (amount < 0n) throw new Error('amount must not be negative');
  const fee = (amount * BigInt(bps)) / 10_000n;
  return { fee, net: amount - fee };
}

export const feeDeadline = (nowMs = Date.now(), seconds = FEE_WRAPPER_DEADLINE_SECONDS): bigint => BigInt(Math.floor(nowMs / 1000) + seconds);

/**
 * What a review screen shows on its "Omega fee" line.
 *   charged = the wrapper (or fee transfer) exists and the live rate is above 0.
 *   Not deployed: nothing is charged; the text says so and names the rate that will apply.
 */
export interface OmegaFeeLine {
  product: FeeProductKey;
  charged: boolean;
  bps: number;
  fee: bigint;
  net: bigint;
  /** Plain text for the review row, e.g. "0.10% (1.25 USDG)" or "None (0.00%)". */
  text: string;
}

export function omegaFeeLine(p: { product: FeeProductKey; amount: bigint; bps: number; deployed: boolean; format?: (v: bigint) => string }): OmegaFeeLine {
  const { fee, net } = wrapperFee(p.amount, p.bps);
  const show = (v: bigint) => (p.format ? p.format(v) : `${v} base units`);
  if (!p.deployed) return { product: p.product, charged: false, bps: 0, fee: 0n, net: p.amount, text: p.bps === 0 ? 'None (0.00%)' : `None yet. ${formatFeeBps(p.bps)} once Omega's fee contracts are live.` };
  if (p.bps === 0) return { product: p.product, charged: false, bps: 0, fee: 0n, net: p.amount, text: 'None (0.00%)' };
  return { product: p.product, charged: fee > 0n, bps: p.bps, fee, net, text: `${formatFeeBps(p.bps)} (${show(fee)})` };
}

/** The Omega contract that charges a product on a chain (wrapper, router or fee address); undefined = not deployed. */
export function feeChargerFor(chainId: number, product: FeeProductKey, d: FeeWrapperDeployment = feeWrapperDeployment(chainId)): Addr | undefined {
  switch (product) {
    case 'BRIDGE_ACROSS':
      return d.acrossWrapper;
    case 'BRIDGE_OFFICIAL':
      return chainId === 1 ? d.l1BridgeWrapper : d.canonicalWithdrawWrapper;
    case 'STEALTH_SEND':
    case 'PUBLIC_SEND':
      return d.transferRouter;
    case 'HOODLOCK_LOCK':
    case 'VAULT_CREATE':
    case 'VAULT_WITHDRAW':
      return directFeeSink(chainId, product, d);
    case 'SWAP_STANDARD':
    case 'SWAP_STABLE':
      return d.universalSwapAdapter;
    default:
      return undefined;
  }
}

/** Result of resolveOmegaFee: what the review shows and, when `charged`, the contract that takes it. */
export interface ResolvedOmegaFee {
  product: FeeProductKey;
  /** Fee contract deployed AND fee table read live. Before that nothing is charged. */
  deployed: boolean;
  /** Live rate when deployed, else the approved starting rate (shown as "once live"). */
  bps: number;
  charger?: Addr;
  table: FeeTable;
}

/**
 * Reads the fee table (when deployed) and decides whether a product is charged now. For apps that do not hold their
 * own fee table cache (extension, mobile). A read failure is an error: callers must not guess a rate.
 */
export async function resolveOmegaFee(rc: ReadClient, product: FeeProductKey, nowMs = Date.now()): Promise<ResolvedOmegaFee> {
  const chainId = rc.chain.id;
  const charger = feeChargerFor(chainId, product);
  const config = OMEGA_FEE_CONFIG_DEPLOYMENTS[chainId] ?? feeWrapperDeployment(chainId).feeConfig;
  const table = config && charger ? await readFeeTable(rc, config, nowMs) : defaultFeeTable(chainId, nowMs);
  const row = table.rows.find((r) => r.product.key === product);
  const bps = row?.bps ?? 0;
  return { product, deployed: table.source === 'onchain' && !!charger, bps, ...(charger ? { charger } : {}), table };
}

// ------------------------------------------------------------------------------------------------ builders
export interface FeeWrapperCall {
  chainId: number;
  to: Addr;
  data: Hex;
  value: bigint;
  /** What this call does, in plain language. */
  description: string;
}

const need = (a: Addr | undefined, what: string): Addr => {
  if (!a || /^0x0{40}$/i.test(a)) throw new Error(`${what} is not deployed on this chain`);
  return getAddress(a) as Addr;
};
const checkBps = (b: number) => {
  if (!Number.isInteger(b) || b < 0 || b > 100) throw new Error('maxFeeBps must be 0..100');
};
const positive = (v: bigint, what = 'amount') => {
  if (v <= 0n) throw new Error(`${what} must be positive`);
};

export interface AcrossWrapperDeposit {
  recipient: Addr;
  inputToken: Addr;
  outputToken: Addr;
  /** Gross amount (before the Omega fee). */
  inputAmount: bigint;
  /** From the Across quote for the NET amount. */
  outputAmount: bigint;
  destinationChainId: number;
  exclusiveRelayer: Addr;
  quoteTimestamp: number;
  fillDeadline: number;
  exclusivityDeadline: number;
}

export function buildAcrossDepositViaOmega(chainId: number, wrapper: Addr | undefined, p: AcrossWrapperDeposit, native: boolean, maxFeeBps: number, deadline: bigint): FeeWrapperCall {
  checkBps(maxFeeBps);
  positive(p.inputAmount);
  positive(p.outputAmount, 'output amount');
  const to = need(wrapper, 'The Omega Across contract');
  const data = encodeFunctionData({
    abi: OMEGA_ACROSS_FEE_WRAPPER_ABI,
    functionName: 'deposit',
    args: [{ recipient: getAddress(p.recipient), inputToken: getAddress(p.inputToken), outputToken: getAddress(p.outputToken), inputAmount: p.inputAmount, outputAmount: p.outputAmount, destinationChainId: BigInt(p.destinationChainId), exclusiveRelayer: getAddress(p.exclusiveRelayer), quoteTimestamp: p.quoteTimestamp, fillDeadline: p.fillDeadline, exclusivityDeadline: p.exclusivityDeadline }, maxFeeBps, deadline],
  });
  return { chainId, to, data, value: native ? p.inputAmount : 0n, description: `Across deposit through Omega: Omega fee up to ${formatFeeBps(maxFeeBps)}, the rest bridged to ${getAddress(p.recipient)} on chain ${p.destinationChainId}` };
}

export function buildCanonicalWithdrawEthViaOmega(chainId: number, wrapper: Addr | undefined, p: { l1Recipient: Addr; amount: bigint; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  const to = need(wrapper, 'The Omega official-bridge contract');
  const data = encodeFunctionData({ abi: OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI, functionName: 'withdrawEth', args: [getAddress(p.l1Recipient), p.maxFeeBps, p.deadline] });
  return { chainId, to, data, value: p.amount, description: `Official bridge to Ethereum through Omega: Omega fee up to ${formatFeeBps(p.maxFeeBps)}, the rest withdrawn to ${getAddress(p.l1Recipient)}` };
}

export function buildCanonicalWithdrawErc20ViaOmega(chainId: number, wrapper: Addr | undefined, p: { l1Token: Addr; amount: bigint; l1Recipient: Addr; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  const to = need(wrapper, 'The Omega official-bridge contract');
  const data = encodeFunctionData({ abi: OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI, functionName: 'withdrawErc20', args: [getAddress(p.l1Token), p.amount, getAddress(p.l1Recipient), p.maxFeeBps, p.deadline] });
  return { chainId, to, data, value: 0n, description: `Official bridge to Ethereum through Omega (token ${getAddress(p.l1Token)}): Omega fee up to ${formatFeeBps(p.maxFeeBps)}` };
}

export interface RetryableGasParams {
  maxSubmissionCost: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
}

const retryableValue = (g: RetryableGasParams) => {
  if (g.gasLimit < 21_000n || g.maxFeePerGas <= 1n || g.maxSubmissionCost <= 0n) throw new Error('retryable gas must be a real estimate (gas limit ≥ 21000)');
  return g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
};

/** Gas limit for an ETH retryable to an account without code (21 000 needed; generous margin, unused gas is refunded). */
export const ETH_RETRYABLE_GAS_LIMIT = 100_000n;

/**
 * Retryable gas for an ETH deposit through OmegaL1BridgeFeeWrapper (read-only): submission fee for empty calldata at
 * the current Ethereum base fee and the child-chain gas price, both with the same buffers as ERC-20 deposits. Unused
 * value is refunded to the recipient on the child chain.
 */
export async function quoteEthRetryableGas(l1: ReadClient, l2: ReadClient, inbox: Addr): Promise<RetryableGasParams> {
  const blk = await l1.client.getBlock();
  const baseFee = blk.baseFeePerGas ?? 0n;
  const sub = (await l1.client.readContract({ address: getAddress(inbox), abi: INBOX_ABI, functionName: 'calculateRetryableSubmissionFee', args: [0n, baseFee] })) as bigint;
  const l2Price = await l2.client.getGasPrice();
  const up = (v: bigint, pct: bigint) => v + (v * pct) / 100n;
  return { maxSubmissionCost: up(sub, RETRYABLE_BUFFERS.submissionPct) || 1n, gasLimit: ETH_RETRYABLE_GAS_LIMIT, maxFeePerGas: up(l2Price, RETRYABLE_BUFFERS.feePerGasPct) };
}

/** Ethereum → Robinhood Chain ETH deposit through Omega. msg.value = amount + retryable gas (gas carries no fee). */
export function buildL1DepositEthViaOmega(wrapper: Addr | undefined, p: { l2Recipient: Addr; amount: bigint; gas: RetryableGasParams; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  const to = need(wrapper, 'The Omega official-bridge contract on Ethereum');
  const g = { maxSubmissionCost: p.gas.maxSubmissionCost, gasLimit: p.gas.gasLimit, maxFeePerGas: p.gas.maxFeePerGas };
  const data = encodeFunctionData({ abi: OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI, functionName: 'depositEth', args: [getAddress(p.l2Recipient), p.amount, g, p.maxFeeBps, p.deadline] });
  return { chainId: 1, to, data, value: p.amount + retryableValue(p.gas), description: `Official bridge to Robinhood Chain through Omega: Omega fee up to ${formatFeeBps(p.maxFeeBps)}, the rest to ${getAddress(p.l2Recipient)}` };
}

/** Standard-gateway ERC-20 only (the contract refuses others; use the direct deposit + buildDirectFeeTransfer). */
export function buildL1DepositErc20ViaOmega(wrapper: Addr | undefined, p: { l1Token: Addr; amount: bigint; l2Recipient: Addr; gas: RetryableGasParams; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  const to = need(wrapper, 'The Omega official-bridge contract on Ethereum');
  const g = { maxSubmissionCost: p.gas.maxSubmissionCost, gasLimit: p.gas.gasLimit, maxFeePerGas: p.gas.maxFeePerGas };
  const data = encodeFunctionData({ abi: OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI, functionName: 'depositErc20', args: [getAddress(p.l1Token), p.amount, getAddress(p.l2Recipient), g, p.maxFeeBps, p.deadline] });
  return { chainId: 1, to, data, value: retryableValue(p.gas), description: `Official bridge to Robinhood Chain through Omega (token ${getAddress(p.l1Token)}): Omega fee up to ${formatFeeBps(p.maxFeeBps)}` };
}

/** Public send through the router. asset null = ETH. Only used when PUBLIC_SEND is above 0. */
export function buildPublicSendViaOmega(chainId: number, router: Addr | undefined, p: { asset: Addr | null; amount: bigint; to: Addr; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  const r = need(router, 'The Omega send contract');
  const asset = p.asset ? getAddress(p.asset) : ZERO;
  const data = encodeFunctionData({ abi: OMEGA_TRANSFER_FEE_ROUTER_ABI, functionName: 'send', args: [asset, p.amount, getAddress(p.to), p.maxFeeBps, p.deadline] });
  return { chainId, to: r, data, value: p.asset ? 0n : p.amount, description: `Send through Omega: Omega fee up to ${formatFeeBps(p.maxFeeBps)}, the rest to ${getAddress(p.to)}` };
}

/** Stealth send through the router: one transaction pays the stealth address and announces it (metadata built on-chain). */
export function buildStealthSendViaOmega(chainId: number, router: Addr | undefined, p: { asset: Addr | null; amount: bigint; stealthAddress: Addr; ephemeralPublicKey: Hex; viewTag: number; announceAsset?: boolean; maxFeeBps: number; deadline: bigint }): FeeWrapperCall {
  checkBps(p.maxFeeBps);
  positive(p.amount);
  if (!/^0x0[23][0-9a-fA-F]{64}$/.test(p.ephemeralPublicKey)) throw new Error('ephemeral public key must be a 33-byte compressed point');
  if (!Number.isInteger(p.viewTag) || p.viewTag < 0 || p.viewTag > 255) throw new Error('view tag must be one byte');
  const r = need(router, 'The Omega send contract');
  const asset = p.asset ? getAddress(p.asset) : ZERO;
  const data = encodeFunctionData({ abi: OMEGA_TRANSFER_FEE_ROUTER_ABI, functionName: 'sendStealth', args: [asset, p.amount, getAddress(p.stealthAddress), p.ephemeralPublicKey, p.viewTag, !!p.announceAsset, p.maxFeeBps, p.deadline] });
  return { chainId, to: r, data, value: p.asset ? 0n : p.amount, description: `Stealth send through Omega: Omega fee up to ${formatFeeBps(p.maxFeeBps)}, the rest to a fresh stealth address, announced in the same transaction` };
}

/**
 * A plain transfer of exactly `fee` to an Omega fee sink (HoodLock lock fee, vault creation fee, custom-gateway bridge
 * deposits). asset null = ETH. The user signs the exact amount; nothing else is approved.
 */
export function buildDirectFeeTransfer(chainId: number, sink: Addr | undefined, p: { asset: Addr | null; fee: bigint; product: FeeProductKey }): FeeWrapperCall {
  positive(p.fee, 'fee');
  const s = need(sink, 'The Omega fee address');
  if (!p.asset) return { chainId, to: s, data: '0x', value: p.fee, description: `Omega fee (${p.product}): ${p.fee} wei to the Omega fee sink` };
  return { chainId, to: getAddress(p.asset) as Addr, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [s, p.fee] }), value: 0n, description: `Omega fee (${p.product}): ${p.fee} base units to the Omega fee sink` };
}

/** Exact-amount approval of the gross amount to a wrapper (never unlimited). */
export function buildWrapperApproval(chainId: number, token: Addr, wrapper: Addr | undefined, amount: bigint): FeeWrapperCall {
  positive(amount);
  const w = need(wrapper, 'The Omega fee contract');
  return { chainId, to: getAddress(token) as Addr, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [w, amount] }), value: 0n, description: `Approve exactly ${amount} base units to the Omega fee contract` };
}

// ------------------------------------------------------------------------------------------------ EIP-5792 batching
export interface WalletCall {
  to: Addr;
  data?: Hex;
  value?: bigint;
}

/** `wallet_sendCalls` request (EIP-5792, version 2.0.0). `atomicRequired`: all calls succeed or none does. */
export function walletSendCallsRequest(chainId: number, from: Addr, calls: readonly WalletCall[], atomicRequired = true) {
  if (calls.length === 0) throw new Error('no calls');
  return {
    method: 'wallet_sendCalls' as const,
    params: [
      {
        version: '2.0.0',
        chainId: toHex(chainId),
        from: getAddress(from),
        atomicRequired,
        calls: calls.map((c) => ({ to: getAddress(c.to), ...(c.data && c.data !== '0x' ? { data: c.data } : {}), ...(c.value && c.value > 0n ? { value: toHex(c.value) } : {}) })),
      },
    ],
  };
}

/**
 * Whether a `wallet_getCapabilities` answer allows an atomic batch on `chainId`. Accepts the final EIP-5792 shape
 * (`atomic.status` "supported" | "ready") and the older draft (`atomicBatch.supported`). Anything else: false, and the
 * app sends the calls one by one (fee transfer first).
 */
export function supportsAtomicBatch(capabilities: unknown, chainId: number): boolean {
  if (!capabilities || typeof capabilities !== 'object') return false;
  const c = capabilities as Record<string, unknown>;
  const per = (c[toHex(chainId)] ?? c[String(chainId)] ?? c['0x0']) as Record<string, unknown> | undefined;
  if (!per || typeof per !== 'object') return false;
  const atomic = per.atomic as { status?: unknown } | undefined;
  if (atomic && (atomic.status === 'supported' || atomic.status === 'ready')) return true;
  const legacy = per.atomicBatch as { supported?: unknown } | undefined;
  return legacy?.supported === true;
}

// ------------------------------------------------------------------------------------------------ decoding
export type DecodedFeeWrapperCall =
  | { fn: 'acrossDeposit'; recipient: Addr; inputToken: Addr; outputToken: Addr; inputAmount: bigint; outputAmount: bigint; destinationChainId: bigint; fillDeadline: number; maxFeeBps: number; deadline: bigint }
  | { fn: 'withdrawEth'; l1Recipient: Addr; maxFeeBps: number; deadline: bigint }
  | { fn: 'withdrawErc20'; l1Token: Addr; amount: bigint; l1Recipient: Addr; maxFeeBps: number; deadline: bigint }
  | { fn: 'depositEth'; l2Recipient: Addr; amount: bigint; gas: RetryableGasParams; maxFeeBps: number; deadline: bigint }
  | { fn: 'depositErc20'; l1Token: Addr; amount: bigint; l2Recipient: Addr; gas: RetryableGasParams; maxFeeBps: number; deadline: bigint }
  | { fn: 'send'; asset: Addr | null; amount: bigint; to: Addr; maxFeeBps: number; deadline: bigint }
  | { fn: 'sendStealth'; asset: Addr | null; amount: bigint; stealthAddress: Addr; ephemeralPubKey: Hex; viewTag: number; announceAsset: boolean; maxFeeBps: number; deadline: bigint };

const lc = (a: unknown) => String(a).toLowerCase() as Addr;
const assetOf = (a: unknown) => (/^0x0{40}$/i.test(String(a)) ? null : lc(a));

/** Decode any Omega fee-wrapper call by its exact shape. Null for anything else. */
export function decodeFeeWrapperCall(data: Hex): DecodedFeeWrapperCall | null {
  for (const abi of [OMEGA_ACROSS_FEE_WRAPPER_ABI, OMEGA_CANONICAL_WITHDRAW_FEE_WRAPPER_ABI, OMEGA_L1_BRIDGE_FEE_WRAPPER_ABI, OMEGA_TRANSFER_FEE_ROUTER_ABI] as const) {
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: abi as never, data }) as typeof d;
    } catch {
      continue;
    }
    const a = (d.args ?? []) as readonly any[];
    switch (d.functionName) {
      case 'deposit': {
        const p = a[0];
        return { fn: 'acrossDeposit', recipient: lc(p.recipient), inputToken: lc(p.inputToken), outputToken: lc(p.outputToken), inputAmount: p.inputAmount, outputAmount: p.outputAmount, destinationChainId: p.destinationChainId, fillDeadline: Number(p.fillDeadline), maxFeeBps: Number(a[1]), deadline: BigInt(a[2]) };
      }
      case 'withdrawEth':
        return { fn: 'withdrawEth', l1Recipient: lc(a[0]), maxFeeBps: Number(a[1]), deadline: BigInt(a[2]) };
      case 'withdrawErc20':
        return { fn: 'withdrawErc20', l1Token: lc(a[0]), amount: a[1], l1Recipient: lc(a[2]), maxFeeBps: Number(a[3]), deadline: BigInt(a[4]) };
      case 'depositEth':
        return { fn: 'depositEth', l2Recipient: lc(a[0]), amount: a[1], gas: { ...a[2] }, maxFeeBps: Number(a[3]), deadline: BigInt(a[4]) };
      case 'depositErc20':
        return { fn: 'depositErc20', l1Token: lc(a[0]), amount: a[1], l2Recipient: lc(a[2]), gas: { ...a[3] }, maxFeeBps: Number(a[4]), deadline: BigInt(a[5]) };
      case 'send':
        return { fn: 'send', asset: assetOf(a[0]), amount: a[1], to: lc(a[2]), maxFeeBps: Number(a[3]), deadline: BigInt(a[4]) };
      case 'sendStealth':
        return { fn: 'sendStealth', asset: assetOf(a[0]), amount: a[1], stealthAddress: lc(a[2]), ephemeralPubKey: a[3], viewTag: Number(a[4]), announceAsset: a[5], maxFeeBps: Number(a[6]), deadline: BigInt(a[7]) };
    }
  }
  return null;
}

/** True when `to` is one of the known Omega fee wrappers on `chainId`. */
export function isOmegaFeeWrapper(chainId: number, to: string, d: FeeWrapperDeployment = feeWrapperDeployment(chainId)): boolean {
  const t = to.toLowerCase();
  return [d.acrossWrapper, d.canonicalWithdrawWrapper, d.transferRouter, d.l1BridgeWrapper].some((a) => !!a && a.toLowerCase() === t);
}

export type { Address };
