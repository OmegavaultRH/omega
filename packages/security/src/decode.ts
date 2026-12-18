/**
 * Calldata decoding for known standards. Decoding by selector tells us what a call *claims* to be; it does not
 * prove the target contract behaves that way (a malicious contract can implement `approve` as anything).
 * Every decoded node carries `standardAssumed` so findings can say so.
 */
import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { decodeUniversalRouterPlan } from './universalRouter.ts';
import { decodeAcrossDepositCall, pinnedAcrossChain, pinnedRelayChain } from './partnerBridge.ts';
import { decodeFeeWrapperCall, decodeRelayDepositCall, decodeRelayFeeWrapperCall, decodeXChainCall } from '@omega/chain';
import { decodeHoodLockCall, HOODLOCK_DEPLOYMENTS } from '@omega/chain';
import { STEALTH_KEYS_DOMAIN } from '@omega/crypto';
import { decodePrivacyCall, type PrivacyCallInfo, type PrivacyKnownAddresses } from './privacyPool.ts';

/** HoodLock locker addresses (all chains). Its calls are decoded with its own ABI only when sent to one of these. */
const HOODLOCK_TARGETS: ReadonlySet<string> = new Set(Object.values(HOODLOCK_DEPLOYMENTS).map((d) => d.address.toLowerCase()));

export const MAX_UINT256 = (1n << 256n) - 1n;
export const MAX_UINT160 = (1n << 160n) - 1n;
export const MAX_UINT48 = (1n << 48n) - 1n;

export const KNOWN_ABI = parseAbi([
  // ERC-20
  'function approve(address spender, uint256 amount) returns (bool)',
  'function increaseAllowance(address spender, uint256 addedValue) returns (bool)',
  'function decreaseAllowance(address spender, uint256 subtractedValue) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  // ERC-721 / ERC-1155
  'function setApprovalForAll(address operator, bool approved)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
  'function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
  'function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
  // EIP-2612
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  // Permit2 (AllowanceTransfer)
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)',
  'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)',
  'function transferFrom(address from, address to, uint160 amount, address token)',
  'function transferFrom((address from, address to, uint160 amount, address token)[] transferDetails)',
  'function lockdown((address token, address spender)[] approvals)',
  'function invalidateNonces(address token, address spender, uint48 newNonce)',
  'function invalidateUnorderedNonces(uint256 wordPos, uint256 mask)',
  // Permit2 (SignatureTransfer): a relayer submits the owner's signature and pulls the tokens
  'function permitTransferFrom(((address token, uint256 amount) permitted, uint256 nonce, uint256 deadline) permit, (address to, uint256 requestedAmount) transferDetails, address owner, bytes signature)',
  'function permitTransferFrom(((address token, uint256 amount)[] permitted, uint256 nonce, uint256 deadline) permit, (address to, uint256 requestedAmount)[] transferDetails, address owner, bytes signature)',
  // ERC-721 permit (Uniswap V3 NonfungiblePositionManager, EIP-4494 style)
  'function permit(address spender, uint256 tokenId, uint256 deadline, uint8 v, bytes32 r, bytes32 s) payable',
  // Uniswap Universal Router (command stream decoded in universalRouter.ts)
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
  'function execute(bytes commands, bytes[] inputs) payable',
  // multicall variants
  'function multicall(bytes[] data) returns (bytes[])',
  'function multicall(uint256 deadline, bytes[] data) returns (bytes[])',
  'function multicall(bytes32 previousBlockhash, bytes[] data) returns (bytes[])',
  // Uniswap v3 SwapRouter02 / v2 router (basic)
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) returns (uint256)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) returns (uint256)',
  'function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) returns (uint256)',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to) returns (uint256)',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])',
  // OmegaUniversalSwapAdapter (any token, fee always in a fee asset)
  'function swap((address user, address tokenIn, address tokenOut, uint256 amountIn, (uint8 kind, address venue, address tokenIn, address tokenOut, bytes data)[] legs, address feeToken, uint16 feeBps, uint256 minAmountOut, address recipient, uint256 nonce, uint64 deadline) q, bytes signature) payable returns (uint256 amountOut, bytes32 receiptId)',
  // OmegaSwapRouter.swapToEth: the same quote; the WETH output is delivered as ETH (no signature: the user sends it)
  'function swapToEth((address user, address tokenIn, address tokenOut, uint256 amountIn, (uint8 kind, address venue, address tokenIn, address tokenOut, bytes data)[] legs, address feeToken, uint16 feeBps, uint256 minAmountOut, address recipient, uint256 nonce, uint64 deadline) q) payable returns (uint256 amountOut, bytes32 receiptId)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient)',
  'function sweepToken(address token, uint256 amountMinimum, address recipient)',
  // Arbitrum canonical bridge (Inbox, L1/L2 GatewayRouter, Outbox, ArbRetryableTx, ArbSys)
  'function depositEth() payable returns (uint256)',
  'function outboundTransfer(address _token, address _to, uint256 _amount, uint256 _maxGas, uint256 _gasPriceBid, bytes _data) payable returns (bytes)',
  'function outboundTransfer(address _l1Token, address _to, uint256 _amount, bytes _data) payable returns (bytes)',
  'function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)',
  'function redeem(bytes32 ticketId) returns (bytes32)',
  'function withdrawEth(address destination) payable returns (uint256)',
  // ERC-5564 stealth announcements and the ERC-6538 stealth meta-address registry
  'function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)',
  'function registerKeys(uint256 schemeId, bytes stealthMetaAddress)',
  'function registerKeysOnBehalf(address registrant, uint256 schemeId, bytes signature, bytes stealthMetaAddress)',
  'function incrementNonce()',
]);

export type DecodedKind =
  | 'erc20_approve'
  | 'erc20_increase_allowance'
  | 'erc20_decrease_allowance'
  | 'erc20_transfer'
  | 'erc20_transfer_from'
  | 'set_approval_for_all'
  | 'nft_safe_transfer'
  | 'erc2612_permit'
  | 'permit2_approve'
  | 'permit2_permit'
  | 'permit2_lockdown'
  | 'permit2_invalidate'
  /** Permit2 AllowanceTransfer.transferFrom / SignatureTransfer.permitTransferFrom / UR PERMIT2_TRANSFER_FROM. */
  | 'permit2_transfer_from'
  /** Container: one child `permit2_transfer_from` per detail. */
  | 'permit2_transfer_batch'
  /** Container: one child `permit2_permit` per token. */
  | 'permit2_permit_batch'
  /** ERC-721 permit for one token id (e.g. a V3 liquidity position). */
  | 'nft_permit'
  | 'multicall'
  /** Universal Router execute / EXECUTE_SUB_PLAN: one child per command. */
  | 'router_execute'
  /** Router pays a token out of its balance (UR TRANSFER, PAY_PORTION, V4 TAKE*). */
  | 'router_payout'
  /** UR BALANCE_CHECK_ERC20. */
  | 'router_check'
  /** UR V4_SWAP, decoded at header level (action list + payout recipients as children). */
  | 'swap_v4'
  /** UR V3/V4_POSITION_MANAGER_CALL: raw position-manager call, not itemized. */
  | 'position_call'
  | 'swap'
  | 'router_misc'
  | 'native_transfer'
  /** Arbitrum canonical bridge call (deposit, withdrawal, outbox claim, retryable redeem). `recipient` = destination. */
  | 'bridge'
  /** HoodLock locker call (lock, extend, withdraw, transferLockOwnership), decoded only at a known locker address. */
  | 'locker'
  /** ERC-5564 Announcer.announce: publishes (stealth address, ephemeral key, metadata). `recipient` is NOT set: nothing is paid. */
  | 'stealth_announce'
  /** ERC-6538 Registry registerKeys / registerKeysOnBehalf / incrementNonce. */
  | 'stealth_register'
  /** OMEGA privacy pool deposit (payable). Decoded at a known pool or by exact call shape (see privacyPool.ts). */
  | 'privacy_deposit'
  /** OMEGA privacy pool withdraw (classical or QuantumAuth); a non-empty `data` adds one `shielded_action` child. */
  | 'privacy_withdraw'
  /** OMEGA privacy pool ragequit (both overloads): the original depositor takes a note back publicly. */
  | 'privacy_ragequit'
  /** PrivacyPoolRegistry createPool / createQuantumAuthPool / markFull. */
  | 'privacy_registry'
  /** ShieldedExit exitRagequit / exitRagequitPQ on an adapter. */
  | 'shielded_exit'
  /** ShieldedBatchSwap execute / refundExpired / retry (permissionless settlement). */
  | 'shielded_batch'
  /** The Withdrawal.data payload of a shielded action (swap / send / bridge / batch intent). `recipient` = final payee. */
  | 'shielded_action'
  | 'unknown';

export interface DecodedCall {
  kind: DecodedKind;
  /** Contract that receives this (sub)call. For multicall children this is the multicall target. */
  target: `0x${string}`;
  selector: Hex | null;
  functionName: string | null;
  args: Record<string, unknown>;
  /** Normalized meaning, filled for known kinds. */
  token?: `0x${string}`;
  spender?: `0x${string}`;
  recipient?: `0x${string}`;
  from?: `0x${string}`;
  amount?: bigint;
  amountMin?: bigint;
  approved?: boolean;
  expiration?: bigint;
  children?: DecodedCall[];
  /** Output token of a swap, when the path is known. */
  tokenOut?: `0x${string}`;
  /** Swap input comes from the caller (true) or from the router's own balance (false). */
  payerIsUser?: boolean;
  /** Signature / execution deadline (unix seconds). */
  deadline?: bigint;
  /** HoodLock: unlock time (lock) or new unlock time (extend), unix seconds. */
  unlockTime?: bigint;
  /** HoodLock lock id (extend, withdraw, transferLockOwnership). */
  lockId?: bigint;
  /** Partner-bridge deposit (Across, Relay): chain the funds are delivered on, when the calldata states it. */
  destinationChainId?: bigint;
  /** Share of the router's balance: value / denominator (PAY_PORTION bips, full-precision 1e18). */
  portion?: { value: bigint; denominator: bigint };
  /** V4_SWAP action names, in order. */
  actions?: string[];
  /** Set on Universal Router command nodes. */
  command?: { index: number; byte: number; name: string; allowRevert: boolean; known: boolean };
  /** Input violates the format (short, dirty, length mismatch): the call would revert or do something non-standard. */
  malformed?: boolean;
  /** Non-standard ABI offsets in the outer call. Semantics follow the offsets, as on chain. */
  nonCanonical?: boolean;
  /** Bytes appended after a standard encoding of the outer call (ignored by the contract). */
  trailingBytes?: number;
  depth: number;
  /** Always true for selector-based decoding: behavior is assumed from the standard, not proven. */
  standardAssumed: true;
  error?: string;
  /** OMEGA privacy-pool / shielded-action details (privacy_* / shielded_* kinds). */
  privacy?: PrivacyCallInfo;
}

export interface DecodeOptions {
  /** Known OMEGA privacy deployment: gates privacy-call decoding by address and enables "unknown pool" checks. */
  privacy?: PrivacyKnownAddresses;
}

const lc = (a: unknown) => String(a).toLowerCase() as `0x${string}`;

export const MAX_MULTICALL_DEPTH = 4;

export function decodeCalldata(target: `0x${string}`, data: Hex | undefined, value = 0n, depth = 0, opts: DecodeOptions = {}): DecodedCall {
  const base = { target: lc(target), depth, standardAssumed: true as const, args: {} };
  if (!data || data === '0x') return { ...base, kind: value > 0n ? 'native_transfer' : 'unknown', selector: null, functionName: null, ...(value > 0n ? { amount: value, recipient: lc(target) } : {}) };
  const selector = data.slice(0, 10).toLowerCase() as Hex;
  if (HOODLOCK_TARGETS.has(base.target)) {
    const h = decodeHoodLockCall(data);
    if (h) {
      const n = { ...base, kind: 'locker' as const, selector, functionName: h.fn };
      switch (h.fn) {
        case 'lock':
          return { ...n, args: { token: h.token, amount: h.amount, unlockTime: h.unlockTime }, token: h.token, amount: h.amount, unlockTime: h.unlockTime };
        case 'extend':
          return { ...n, args: { id: h.id, newUnlockTime: h.newUnlockTime }, lockId: h.id, unlockTime: h.newUnlockTime };
        case 'withdraw':
          return { ...n, args: { id: h.id }, lockId: h.id };
        case 'transferLockOwnership':
          return { ...n, args: { id: h.id, newOwner: h.newOwner }, lockId: h.id, recipient: h.newOwner };
      }
    }
  }
  // Partner bridges, decoded only at pinned addresses (the selectors are generic): Across SpokePool deposits state the
  // recipient, output token and destination chain; a Relay depository deposit binds only depositor, token, amount and
  // an order id (the recipient lives in Relay's off-chain order).
  if (pinnedAcrossChain(base.target) !== undefined) {
    const a = decodeAcrossDepositCall(data);
    if (a) {
      return { ...base, kind: 'bridge', selector, functionName: a.fn, args: { depositor: a.depositor, recipient: a.recipient, inputToken: a.inputToken, outputToken: a.outputToken, inputAmount: a.inputAmount, outputAmount: a.outputAmount, destinationChainId: a.destinationChainId, exclusiveRelayer: a.exclusiveRelayer, fillDeadline: a.fillDeadline, message: a.message }, ...(a.recipient ? { recipient: a.recipient } : {}), ...(a.inputToken ? { token: a.inputToken } : {}), ...(a.outputToken ? { tokenOut: a.outputToken } : {}), ...(a.depositor ? { from: a.depositor } : {}), amount: a.inputAmount, amountMin: a.outputAmount, destinationChainId: a.destinationChainId, deadline: BigInt(a.fillDeadline) };
    }
  }
  if (pinnedRelayChain(base.target) !== undefined) {
    const r = decodeRelayDepositCall(data);
    if (r) {
      const depositor = r.depositor.toLowerCase() as `0x${string}`;
      return { ...base, kind: 'bridge', selector, functionName: r.fn, args: { depositor, relayOrderId: r.id, ...(r.token ? { token: r.token.toLowerCase() } : {}) }, from: depositor, amount: r.fn === 'depositNative' ? value : (r.amount ?? 0n), ...(r.token ? { token: r.token.toLowerCase() as `0x${string}` } : {}) };
    }
  }
  // Omega Relay fee wrapper (add-on, docs/relay-fee.md): deposits exactly the Relay order amount for msg.sender (the
  // signer is the depositor) and takes the Omega fee on top, capped by `omegaMaxFeeBps`.
  const rw = decodeRelayFeeWrapperCall(data);
  if (rw) {
    const args = { omegaMaxFeeBps: rw.maxFeeBps, omegaFeeWrapper: true, relayOrderId: rw.orderId, depositAmount: rw.depositAmount, ...(rw.fn === 'relayDepositErc20' ? { token: rw.token } : {}) };
    return { ...base, kind: 'bridge', selector, functionName: rw.fn === 'relayDepositNative' ? 'depositNative' : 'depositErc20', args, ...(rw.fn === 'relayDepositErc20' ? { token: rw.token } : {}), amount: rw.depositAmount, deadline: rw.deadline };
  }
  // Omega fee wrappers (contracts/src/fees), decoded by exact call shape. The Omega fee is capped by `omegaMaxFeeBps`.
  const fw = decodeFeeWrapperCall(data);
  if (fw) {
    const n = { ...base, selector, functionName: fw.fn === 'acrossDeposit' ? 'deposit' : fw.fn };
    const fee = { omegaMaxFeeBps: fw.maxFeeBps, omegaFeeWrapper: true };
    switch (fw.fn) {
      case 'acrossDeposit':
        return { ...n, kind: 'bridge', args: { ...fee, recipient: fw.recipient, inputToken: fw.inputToken, outputToken: fw.outputToken, inputAmount: fw.inputAmount, outputAmount: fw.outputAmount, destinationChainId: fw.destinationChainId, fillDeadline: fw.fillDeadline }, recipient: fw.recipient, token: fw.inputToken, tokenOut: fw.outputToken, amount: fw.inputAmount, amountMin: fw.outputAmount, destinationChainId: fw.destinationChainId, deadline: fw.deadline };
      case 'withdrawEth':
        return { ...n, kind: 'bridge', args: fee, recipient: fw.l1Recipient, amount: value, deadline: fw.deadline };
      case 'withdrawErc20':
        return { ...n, kind: 'bridge', args: fee, token: fw.l1Token, recipient: fw.l1Recipient, amount: fw.amount, deadline: fw.deadline };
      case 'depositEth':
        return { ...n, kind: 'bridge', args: { ...fee, gas: fw.gas }, recipient: fw.l2Recipient, amount: fw.amount, deadline: fw.deadline };
      case 'depositErc20':
        return { ...n, kind: 'bridge', args: { ...fee, gas: fw.gas }, token: fw.l1Token, recipient: fw.l2Recipient, amount: fw.amount, deadline: fw.deadline };
      case 'send':
        return { ...n, kind: fw.asset ? 'erc20_transfer' : 'native_transfer', args: fee, ...(fw.asset ? { token: fw.asset } : {}), recipient: fw.to, amount: fw.amount, deadline: fw.deadline };
      case 'sendStealth':
        return { ...n, kind: fw.asset ? 'erc20_transfer' : 'native_transfer', args: { ...fee, stealth: true, viewTag: fw.viewTag }, ...(fw.asset ? { token: fw.asset } : {}), recipient: fw.stealthAddress, amount: fw.amount, deadline: fw.deadline };
    }
  }
  // Omega's own bridge endpoints (contracts/src/xchain), decoded by exact call shape. `args.xchain` names the step.
  const xc = decodeXChainCall(data);
  if (xc) {
    const n = { ...base, kind: 'bridge' as const, selector, functionName: xc.fn };
    const asset = (a: `0x${string}`) => (/^0x0{40}$/.test(a) ? {} : { token: a });
    switch (xc.fn) {
      case 'open':
        return { ...n, args: { xchain: 'open', omegaMaxFeeBps: xc.maxFeeBps, omegaFeeWrapper: true, inputAsset: xc.inputAsset, outputAsset: xc.outputAsset, outputAmount: xc.outputAmount, fillDeadline: xc.fillDeadline }, ...asset(xc.inputAsset), ...(/^0x0{40}$/.test(xc.outputAsset) ? {} : { tokenOut: xc.outputAsset }), recipient: xc.recipient, amount: xc.amount, amountMin: xc.outputAmount, deadline: xc.deadline };
      case 'fill':
        return { ...n, args: { xchain: 'fill', intentId: xc.intentId, repayTo: xc.repayTo, srcChainId: xc.intent.srcChainId, depositor: xc.intent.depositor, fillDeadline: xc.intent.fillDeadline }, ...asset(xc.intent.outputAsset), recipient: xc.intent.recipient, amount: xc.intent.outputAmount, destinationChainId: xc.intent.dstChainId, deadline: xc.intent.fillDeadline };
      case 'cancelExpired':
        return { ...n, args: { xchain: 'cancel', intentId: xc.intentId, depositor: xc.intent.depositor, fillDeadline: xc.intent.fillDeadline }, ...asset(xc.intent.inputAsset), recipient: xc.intent.depositor, amount: xc.intent.inputAmount + xc.intent.feeAmount, destinationChainId: xc.intent.srcChainId };
      case 'refund':
        return { ...n, args: { xchain: 'refund', intentId: xc.intentId } };
      case 'claim':
        return { ...n, args: { xchain: 'claim', asset: xc.asset }, ...asset(xc.asset), recipient: xc.to };
      case 'flushFees':
        return { ...n, args: { xchain: 'flushFees', asset: xc.asset }, ...asset(xc.asset) };
      case 'resendMessage':
        return { ...n, args: { xchain: 'resend', intentId: xc.intentId } };
      case 'receiveMessage':
        return { ...n, args: { xchain: 'receiveMessage', kind: xc.kind, intentId: xc.intentId, repayTo: xc.repayTo, srcNonce: xc.srcNonce } };
    }
  }
  // OMEGA privacy pools / shielded actions: at a known address, or by exact call shape (privacyPool.ts).
  const priv = decodePrivacyCall(base.target, data, value, depth, opts.privacy);
  if (priv) return priv;
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: KNOWN_ABI, data }) as { functionName: string; args?: readonly unknown[] };
  } catch {
    return { ...base, kind: 'unknown', selector, functionName: null };
  }
  const a = (decoded.args ?? []) as readonly any[];
  const fn = decoded.functionName;
  const node: DecodedCall = { ...base, kind: 'unknown', selector, functionName: fn, args: Object.fromEntries(a.map((v, i) => [String(i), v])) };
  switch (fn) {
    case 'approve':
      if (a.length === 2) return { ...node, kind: 'erc20_approve', token: lc(target), spender: lc(a[0]), amount: a[1] };
      return { ...node, kind: 'permit2_approve', token: lc(a[0]), spender: lc(a[1]), amount: a[2], expiration: BigInt(a[3]) };
    case 'increaseAllowance':
      return { ...node, kind: 'erc20_increase_allowance', token: lc(target), spender: lc(a[0]), amount: a[1] };
    case 'decreaseAllowance':
      return { ...node, kind: 'erc20_decrease_allowance', token: lc(target), spender: lc(a[0]), amount: a[1] };
    case 'transfer':
      return { ...node, kind: 'erc20_transfer', token: lc(target), recipient: lc(a[0]), amount: a[1] };
    case 'transferFrom':
      if (a.length === 3) return { ...node, kind: 'erc20_transfer_from', token: lc(target), from: lc(a[0]), recipient: lc(a[1]), amount: a[2] };
      if (a.length === 4) return { ...node, kind: 'permit2_transfer_from', from: lc(a[0]), recipient: lc(a[1]), amount: a[2], token: lc(a[3]) };
      return { ...node, kind: 'permit2_transfer_batch', args: { count: (a[0] as any[]).length }, children: (a[0] as any[]).map((d, i) => ({ ...node, functionName: `transferFrom[${i}]`, depth: depth + 1, args: { ...d }, kind: 'permit2_transfer_from' as const, from: lc(d.from), recipient: lc(d.to), amount: d.amount, token: lc(d.token) })) };
    case 'permitTransferFrom': {
      const permitted = (Array.isArray(a[0].permitted) ? a[0].permitted : [a[0].permitted]) as any[];
      const details = (Array.isArray(a[1]) ? a[1] : [a[1]]) as any[];
      const kids = details.map((d, i) => ({ ...node, functionName: `permitTransferFrom[${i}]`, depth: depth + 1, args: { ...d }, kind: 'permit2_transfer_from' as const, from: lc(a[2]), recipient: lc(d.to), amount: d.requestedAmount, deadline: a[0].deadline, ...(permitted[i]?.token ? { token: lc(permitted[i].token) } : {}) }));
      if (!Array.isArray(a[1])) return { ...kids[0]!, functionName: 'permitTransferFrom', depth };
      return { ...node, kind: 'permit2_transfer_batch', deadline: a[0].deadline, children: kids };
    }
    case 'invalidateNonces':
      return { ...node, kind: 'permit2_invalidate', token: lc(a[0]), spender: lc(a[1]) };
    case 'invalidateUnorderedNonces':
      return { ...node, kind: 'permit2_invalidate' };
    case 'execute': {
      const deadline = a.length === 3 ? (a[2] as bigint) : undefined;
      const res = decodeUniversalRouterPlan(lc(target), a[0] as Hex, a[1] as Hex[], depth, { ...node, ...(deadline !== undefined ? { deadline } : {}) });
      const enc = canonicalForm(fn, a, data);
      return enc === 'canonical' ? res : typeof enc === 'number' ? { ...res, trailingBytes: enc } : { ...res, nonCanonical: true };
    }
    case 'setApprovalForAll':
      return { ...node, kind: 'set_approval_for_all', token: lc(target), spender: lc(a[0]), approved: a[1] };
    case 'safeTransferFrom':
    case 'safeBatchTransferFrom':
      return { ...node, kind: 'nft_safe_transfer', token: lc(target), from: lc(a[0]), recipient: lc(a[1]) };
    case 'permit':
      if (a.length === 7) return { ...node, kind: 'erc2612_permit', token: lc(target), from: lc(a[0]), spender: lc(a[1]), amount: a[2], expiration: a[3] };
      if (a.length === 6) return { ...node, kind: 'nft_permit', token: lc(target), spender: lc(a[0]), deadline: a[2], args: { spender: a[0], tokenId: a[1], deadline: a[2] } };
      if (Array.isArray(a[1].details)) {
        const p = a[1];
        return {
          ...node,
          kind: 'permit2_permit_batch',
          from: lc(a[0]),
          spender: lc(p.spender),
          deadline: p.sigDeadline,
          children: (p.details as any[]).map((d, i) => ({ ...node, functionName: `permit[${i}]`, depth: depth + 1, args: { ...d }, kind: 'permit2_permit' as const, from: lc(a[0]), token: lc(d.token), spender: lc(p.spender), amount: d.amount, expiration: BigInt(d.expiration), deadline: p.sigDeadline })),
        };
      }
      return { ...node, kind: 'permit2_permit', from: lc(a[0]), token: lc(a[1].details.token), spender: lc(a[1].spender), amount: a[1].details.amount, expiration: BigInt(a[1].details.expiration), deadline: a[1].sigDeadline };
    case 'lockdown':
      return { ...node, kind: 'permit2_lockdown', children: (a[0] as any[]).map((p, i) => ({ ...node, functionName: `lockdown[${i}]`, depth: depth + 1, args: { ...p }, kind: 'permit2_invalidate' as const, token: lc(p.token), spender: lc(p.spender) })) };
    case 'multicall': {
      const calls = (a.length === 1 ? a[0] : a[1]) as Hex[];
      if (depth >= MAX_MULTICALL_DEPTH) return { ...node, kind: 'multicall', error: 'multicall nesting too deep; not analyzed', children: [] };
      return { ...node, kind: 'multicall', children: calls.map((c) => decodeCalldata(target, c, 0n, depth + 1, opts)) };
    }
    case 'exactInputSingle':
      return { ...node, kind: 'swap', token: lc(a[0].tokenIn), recipient: lc(a[0].recipient), amount: a[0].amountIn, amountMin: a[0].amountOutMinimum };
    case 'exactOutputSingle':
      return { ...node, kind: 'swap', token: lc(a[0].tokenIn), recipient: lc(a[0].recipient), amount: a[0].amountInMaximum, amountMin: a[0].amountOut };
    case 'exactInput':
      return { ...node, kind: 'swap', recipient: lc(a[0].recipient), amount: a[0].amountIn, amountMin: a[0].amountOutMinimum };
    case 'swapExactTokensForTokens':
      return { ...node, kind: 'swap', token: lc((a[2] as string[])[0]), recipient: lc(a[3]), amount: a[0], amountMin: a[1] };
    case 'swapExactETHForTokens':
      return { ...node, kind: 'swap', recipient: lc(a[2]), amount: value, amountMin: a[0] };
    case 'swap':
    case 'swapToEth': {
      // OmegaUniversalSwapAdapter / OmegaSwapRouter .swap(UniversalSwapQuote, signature); OmegaSwapRouter.swapToEth(q)
      const q = a[0];
      const legs = (q.legs as any[]).map((l) => ({ kind: Number(l.kind), venue: lc(l.venue), tokenIn: lc(l.tokenIn), tokenOut: lc(l.tokenOut), data: l.data as Hex }));
      const toEth = fn === 'swapToEth';
      return {
        ...node,
        kind: 'swap',
        args: { quote: { ...q, legs }, signature: toEth ? '0x' : a[1], universal: true, receiveEth: toEth, feeToken: lc(q.feeToken), feeBps: Number(q.feeBps), nonce: q.nonce },
        from: lc(q.user),
        token: lc(q.tokenIn),
        tokenOut: lc(q.tokenOut),
        recipient: lc(q.recipient),
        amount: q.amountIn,
        amountMin: q.minAmountOut,
        deadline: BigInt(q.deadline),
      };
    }
    case 'unwrapWETH9':
      return { ...node, kind: 'router_misc', recipient: lc(a[1]), amountMin: a[0] };
    case 'sweepToken':
      return { ...node, kind: 'router_misc', token: lc(a[0]), recipient: lc(a[2]), amountMin: a[1] };
    case 'depositEth':
      // Credited to the caller's own address on the child chain (aliased if the caller has code).
      return { ...node, kind: 'bridge', amount: value };
    case 'outboundTransfer':
      return { ...node, kind: 'bridge', token: lc(a[0]), recipient: lc(a[1]), amount: a[2] };
    case 'executeTransaction':
      return { ...node, kind: 'bridge', recipient: lc(a[3]), amount: a[7], args: { index: a[1], l2Sender: a[2], to: a[3], value: a[7] } };
    case 'redeem':
      return { ...node, kind: 'bridge', args: { ticketId: a[0] } };
    case 'withdrawEth':
      return { ...node, kind: 'bridge', recipient: lc(a[0]), amount: value };
    case 'announce':
      return { ...node, kind: 'stealth_announce', args: { schemeId: a[0], stealthAddress: lc(a[1]), ephemeralPubKey: a[2], metadata: a[3] } };
    case 'registerKeys':
      return { ...node, kind: 'stealth_register', args: { schemeId: a[0], stealthMetaAddress: a[1] } };
    case 'registerKeysOnBehalf':
      return { ...node, kind: 'stealth_register', args: { registrant: lc(a[0]), schemeId: a[1], stealthMetaAddress: a[3] } };
    case 'incrementNonce':
      return { ...node, kind: 'stealth_register', args: {} };
  }
  return node;
}

/**
 * Compares `data` with a fresh standard encoding of what was decoded: 'canonical', the number of bytes appended after a
 * standard encoding (some front ends append an attribution tag; contracts ignore it), or 'odd' (offsets that a standard
 * encoder never writes, e.g. overlapping or out-of-order dynamic parts).
 */
export function canonicalForm(fn: string, args: readonly unknown[], data: Hex): 'canonical' | 'odd' | number {
  try {
    const enc = encodeFunctionData({ abi: KNOWN_ABI, functionName: fn as never, args: args as never }).toLowerCase();
    const d = data.toLowerCase();
    if (enc === d) return 'canonical';
    if (d.startsWith(enc)) return (d.length - enc.length) / 2;
    return 'odd';
  } catch {
    return 'odd';
  }
}

/** Depth-first list of all decoded nodes (multicall children included). */
export function flattenCalls(c: DecodedCall): DecodedCall[] {
  return [c, ...(c.children ?? []).flatMap(flattenCalls)];
}

/**
 * "Effectively unlimited" threshold. 2^128 base units (3.4e38) is far above any real token supply, so an approval at or
 * above it can drain the whole balance. A threshold at 2^255 (or 2^159 for Permit2's uint160) let an attacker pick
 * 2^254 / 2^200 and be shown as an ordinary "Token approval" (red team RT-A3).
 */
export const UNLIMITED_THRESHOLD = 1n << 128n;

export function isUnlimited(_kind: DecodedKind, amount: bigint | undefined): boolean {
  if (amount === undefined) return false;
  return amount >= UNLIMITED_THRESHOLD;
}

/** Standard calls that are not payable: native value sent with one of these is never part of the call's meaning. */
export const NON_PAYABLE_KINDS: ReadonlySet<DecodedKind> = new Set<DecodedKind>([
  'erc20_approve', 'erc20_increase_allowance', 'erc20_decrease_allowance', 'erc20_transfer', 'erc20_transfer_from',
  'set_approval_for_all', 'nft_safe_transfer', 'erc2612_permit', 'permit2_approve', 'permit2_permit', 'permit2_lockdown',
  'permit2_invalidate', 'permit2_transfer_from', 'permit2_transfer_batch', 'permit2_permit_batch',
  'stealth_announce', 'stealth_register',
  'privacy_withdraw', 'privacy_ragequit', 'privacy_registry', 'shielded_exit', 'shielded_batch',
]);

// ---- EIP-712 typed data (permit signatures) ----
export interface TypedDataInput {
  domain: { name?: string; version?: string; chainId?: number | bigint | string; verifyingContract?: string };
  primaryType: string;
  types: Record<string, { name: string; type: string }[]>;
  message: Record<string, unknown>;
}

export interface DecodedTypedData {
  kind: 'erc2612_permit' | 'permit2_single' | 'permit2_batch' | 'permit2_transfer_from' | 'dai_permit'
    /** OMEGA's fixed stealth-key derivation message: the signature IS the user's stealth spending and viewing keys. */
    | 'stealth_key_derivation'
    /** ERC-6538 Erc6538RegistryEntry: lets anyone publish this meta-address for the signer. */
    | 'erc6538_registry_entry'
    | 'unknown';
  chainId?: number;
  verifyingContract?: `0x${string}`;
  approvals: { token?: `0x${string}`; spender: `0x${string}`; amount?: bigint; expiration?: bigint }[];
  deadline?: bigint;
  /** Stealth: meta-address being registered (erc6538_registry_entry) or the account the keys are for (derivation). */
  stealth?: { stealthMetaAddress?: string; account?: string; schemeId?: bigint; nonce?: bigint };
}

const big = (v: unknown): bigint | undefined => {
  try {
    return v === undefined || v === null ? undefined : BigInt(v as string);
  } catch {
    return undefined;
  }
};

function permitFields(t: TypedDataInput): string[] {
  const f = Object.hasOwn(t.types ?? {}, 'Permit') ? t.types.Permit : undefined;
  return Array.isArray(f) ? f.map((x) => String(x?.name)) : [];
}

export function decodeTypedData(t: TypedDataInput): DecodedTypedData {
  const chainId = t.domain.chainId !== undefined ? Number(t.domain.chainId) : undefined;
  const vc = t.domain.verifyingContract ? lc(t.domain.verifyingContract) : undefined;
  const base = { ...(chainId !== undefined ? { chainId } : {}), ...(vc ? { verifyingContract: vc } : {}) };
  const m = t.message as Record<string, any>;
  // Decide by domain name + declared struct, as with permits: the wallet signs exactly these fields.
  if (t.primaryType === 'StealthKeys' && t.domain.name === STEALTH_KEYS_DOMAIN.name) {
    return { ...base, kind: 'stealth_key_derivation', approvals: [], stealth: { account: m.account !== undefined ? lc(m.account) : undefined, schemeId: big(m.schemeId) } };
  }
  if (t.primaryType === 'Erc6538RegistryEntry') {
    return { ...base, kind: 'erc6538_registry_entry', approvals: [], stealth: { stealthMetaAddress: typeof m.stealthMetaAddress === 'string' ? m.stealthMetaAddress : undefined, schemeId: big(m.schemeId), nonce: big(m.nonce) } };
  }
  switch (t.primaryType) {
    case 'Permit':
      // Decide by the declared struct, never by message keys: the wallet signs only the fields in `types`, so a decoy
      // `allowed: false` next to an ERC-2612 `value` must not turn an unlimited permit into "0" (red team RT-A4).
      if (permitFields(t).includes('allowed')) return { ...base, kind: 'dai_permit', approvals: [{ token: vc, spender: lc(m.spender), amount: m.allowed ? MAX_UINT256 : 0n, expiration: big(m.expiry) }] };
      return { ...base, kind: 'erc2612_permit', approvals: [{ token: vc, spender: lc(m.spender), amount: big(m.value) }], deadline: big(m.deadline) };
    case 'PermitSingle':
      return { ...base, kind: 'permit2_single', approvals: [{ token: lc(m.details?.token), spender: lc(m.spender), amount: big(m.details?.amount), expiration: big(m.details?.expiration) }], deadline: big(m.sigDeadline) };
    case 'PermitBatch':
      return { ...base, kind: 'permit2_batch', approvals: ((m.details as any[]) ?? []).map((d) => ({ token: lc(d.token), spender: lc(m.spender), amount: big(d.amount), expiration: big(d.expiration) })), deadline: big(m.sigDeadline) };
    case 'PermitTransferFrom':
    case 'PermitBatchTransferFrom':
    // Permit2 SignatureTransfer with a witness (UniswapX-style orders): same one-shot token pull (red team RT-A5).
    case 'PermitWitnessTransferFrom':
    case 'PermitBatchWitnessTransferFrom': {
      const perms = Array.isArray(m.permitted) ? m.permitted : [m.permitted];
      return { ...base, kind: 'permit2_transfer_from', approvals: perms.map((p: any) => ({ token: lc(p?.token), spender: lc(m.spender), amount: big(p?.amount) })), deadline: big(m.deadline) };
    }
  }
  return { ...base, kind: 'unknown', approvals: [] };
}
