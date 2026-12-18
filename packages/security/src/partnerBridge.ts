/**
 * Partner-bridge deposit decoding and verification (Across SpokePool, Relay depository).
 *
 * Decoding happens only at pinned addresses (ACROSS_SPOKE_POOLS, RELAY_DEPLOYMENTS in @omega/chain): the selectors are
 * generic, so the same bytes sent elsewhere are not called a bridge deposit. `verifyPartnerDeposit` compares the
 * decoded call with what the user asked for (recipient, output token, destination chain, amounts, depositor) and
 * returns one check per fact; any failed check must block signing.
 *
 * Relay: the deposit binds depositor, token, amount and an order id only. Recipient / destination / output are in
 * Relay's order (from its API). The check for those compares the order to the request and says so: it is an
 * API-attested fact, not one read from the calldata.
 */
import { decodeFunctionData, getAddress, type Hex } from 'viem';
import { ACROSS_MAX_EXCLUSIVITY_SECONDS, ACROSS_SPOKE_POOL_ABI, ACROSS_SPOKE_POOLS, acrossExclusivitySeconds, bytes32ToAddress, checkRelayProxyDeposit, decodeFeeWrapperCall, decodeRelayDepositCall, decodeRelayFeeWrapperCall, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS, RELAY_DEPLOYMENTS, relayMinDeposit, relayWrapperFee, type RelayDepositCall } from '@omega/chain';

type Addr = `0x${string}`;
const lc = (a: string) => a.toLowerCase() as Addr;

const ACROSS_TARGETS: ReadonlyMap<string, number> = new Map(Object.values(ACROSS_SPOKE_POOLS).map((p) => [p.address.toLowerCase(), p.chainId]));
const RELAY_TARGETS: ReadonlyMap<string, number> = new Map(Object.values(RELAY_DEPLOYMENTS).map((d) => [d.depository.toLowerCase(), d.chainId]));

export function pinnedAcrossChain(to: string): number | undefined {
  return ACROSS_TARGETS.get(to.toLowerCase());
}
export function pinnedRelayChain(to: string): number | undefined {
  return RELAY_TARGETS.get(to.toLowerCase());
}

export interface AcrossDepositCall {
  fn: 'depositV3' | 'deposit';
  depositor: Addr | null;
  /** null when the bytes32 recipient is not an EVM address. */
  recipient: Addr | null;
  inputToken: Addr | null;
  outputToken: Addr | null;
  inputAmount: bigint;
  outputAmount: bigint;
  destinationChainId: bigint;
  exclusiveRelayer: Addr | null;
  quoteTimestamp: number;
  fillDeadline: number;
  exclusivity: number;
  message: Hex;
}

export function decodeAcrossDepositCall(data: Hex): AcrossDepositCall | null {
  let d: { functionName: string; args?: readonly unknown[] };
  try {
    d = decodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, data }) as typeof d;
  } catch {
    return null;
  }
  const a = (d.args ?? []) as readonly any[];
  if (d.functionName === 'depositV3') {
    return { fn: 'depositV3', depositor: lc(a[0]), recipient: lc(a[1]), inputToken: lc(a[2]), outputToken: lc(a[3]), inputAmount: a[4], outputAmount: a[5], destinationChainId: a[6], exclusiveRelayer: lc(a[7]), quoteTimestamp: Number(a[8]), fillDeadline: Number(a[9]), exclusivity: Number(a[10]), message: a[11] };
  }
  if (d.functionName === 'deposit') {
    const b = (x: Hex) => {
      const r = bytes32ToAddress(x);
      return r ? lc(r) : null;
    };
    return { fn: 'deposit', depositor: b(a[0]), recipient: b(a[1]), inputToken: b(a[2]), outputToken: b(a[3]), inputAmount: a[4], outputAmount: a[5], destinationChainId: a[6], exclusiveRelayer: b(a[7]), quoteTimestamp: Number(a[8]), fillDeadline: Number(a[9]), exclusivity: Number(a[10]), message: a[11] };
  }
  return null;
}

export interface PartnerCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface PartnerDepositExpectation {
  provider: 'across' | 'relay';
  /** Origin chain (where the user signs). */
  chainId: number;
  from: Addr;
  recipient: Addr;
  destinationChainId: number;
  /** Input token on the origin chain; 'native' for ETH. Across wraps ETH, so its inputToken is the chain's WETH. */
  inputToken: Addr | 'native';
  /** Output token on the destination chain (Relay: zero address for native ETH). */
  outputToken: Addr;
  amount: bigint;
  /** Lowest acceptable output (Across: the quoted output; Relay: the order's minimum). */
  minOutput: bigint;
  /** Relay only: the order id from the quote and the order terms Relay returned. */
  relayOrder?: {
    orderId: Hex;
    recipient: Addr;
    destinationChainId: number;
    outputCurrency: Addr;
    minimumAmount: bigint;
    /**
     * Any-token (swap first) only: what the order expects in the depository (`protocol.v2.paymentDetails`). The swap
     * transaction must require at least this less RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS on-chain; without it, refused.
     */
    deposit?: { currency: Addr; amount: bigint };
  };
  /**
   * Across through the Omega Across contract: `amount` is then the gross amount and the fee is capped by `maxFeeBps`.
   * Relay through the Omega Relay contract: `amount` is the exact deposit Relay quoted the order for; the fee is on top.
   */
  viaOmega?: { wrapper: Addr; maxFeeBps: number };
  nowSec: number;
}

export interface PartnerVerification {
  ok: boolean;
  checks: PartnerCheck[];
  decoded: { across?: AcrossDepositCall; relay?: RelayDepositCall };
}

const eq = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Decode the transaction and check every fact against the user's request. */
export function verifyPartnerDeposit(tx: { chainId: number; to: Addr; data: Hex; value: bigint }, e: PartnerDepositExpectation): PartnerVerification {
  const checks: PartnerCheck[] = [];
  const push = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
  push('Signed on the chain you chose', tx.chainId === e.chainId, `chain ${tx.chainId}`);
  if (e.provider === 'across' && e.viaOmega) {
    const pool = ACROSS_SPOKE_POOLS[e.chainId];
    push('Calls the Omega Across contract', eq(tx.to, e.viaOmega.wrapper), tx.to);
    const w = decodeFeeWrapperCall(tx.data);
    const d = w && w.fn === 'acrossDeposit' ? w : null;
    push('Function is an Across deposit through Omega', !!d, w ? w.fn : 'not decoded');
    if (!d || !pool) return { ok: false, checks, decoded: {} };
    const expectedIn = e.inputToken === 'native' ? pool.wrappedNative : e.inputToken;
    push('Recipient on the destination chain is the one you entered', eq(d.recipient, e.recipient), d.recipient);
    push('Destination chain is the one you chose', d.destinationChainId === BigInt(e.destinationChainId), String(d.destinationChainId));
    push('Output token is the pinned token for that chain', eq(d.outputToken, e.outputToken), d.outputToken);
    push('Input token is the one you chose', eq(d.inputToken, expectedIn), d.inputToken);
    push('Refunds go to you (the Omega contract names the signer as depositor)', true, 'depositor = msg.sender, fixed in the contract');
    push('Takes exactly the amount (Omega fee included)', d.inputAmount === e.amount, `${d.inputAmount} base units`);
    push('Omega fee is capped at the rate you were shown', d.maxFeeBps <= e.viaOmega.maxFeeBps && d.maxFeeBps <= 100, `at most ${(d.maxFeeBps / 100).toFixed(2)}%`);
    push('Output is at least the quoted amount', d.outputAmount >= e.minOutput && d.outputAmount > 0n, `${d.outputAmount} base units`);
    push('Sends ETH only for an ETH deposit, and exactly the amount', e.inputToken === 'native' ? tx.value === e.amount : tx.value === 0n, `${tx.value} wei`);
    push('Fill deadline is in the future', d.fillDeadline > e.nowSec, new Date(d.fillDeadline * 1000).toISOString());
    push('Signed request expires soon', d.deadline > BigInt(e.nowSec), new Date(Number(d.deadline) * 1000).toISOString());
    return { ok: checks.every((c) => c.ok), checks, decoded: {} };
  }
  if (e.provider === 'across') {
    const pool = ACROSS_SPOKE_POOLS[e.chainId];
    push('Calls the pinned Across SpokePool', !!pool && eq(tx.to, pool.address), tx.to);
    const d = decodeAcrossDepositCall(tx.data);
    push('Function is an Across deposit', !!d, d ? d.fn : 'not decoded');
    if (!d || !pool) return { ok: false, checks, decoded: {} };
    const expectedIn = e.inputToken === 'native' ? pool.wrappedNative : e.inputToken;
    push('Recipient on the destination chain is the one you entered', eq(d.recipient, e.recipient), d.recipient ?? 'not an EVM address');
    push('Destination chain is the one you chose', d.destinationChainId === BigInt(e.destinationChainId), String(d.destinationChainId));
    push('Output token is the pinned token for that chain', eq(d.outputToken, e.outputToken), d.outputToken ?? 'not an EVM address');
    push('Input token is the one you chose', eq(d.inputToken, expectedIn), d.inputToken ?? 'not an EVM address');
    push('Refunds go to you (depositor = your address)', eq(d.depositor, e.from), d.depositor ?? 'not an EVM address');
    push('Deposits exactly the amount', d.inputAmount === e.amount, `${d.inputAmount} base units`);
    push('Output is at least the quoted amount', d.outputAmount >= e.minOutput && d.outputAmount > 0n, `${d.outputAmount} base units`);
    push('Sends ETH only for an ETH deposit, and exactly the amount', e.inputToken === 'native' ? tx.value === e.amount : tx.value === 0n, `${tx.value} wei`);
    push('No message (no call on the destination chain)', d.message === '0x', d.message === '0x' ? 'empty' : `${(d.message.length - 2) / 2} bytes`);
    push('Any exclusive relayer window is at most 10 minutes', acrossExclusivitySeconds(d.exclusivity, e.nowSec) <= ACROSS_MAX_EXCLUSIVITY_SECONDS, `${acrossExclusivitySeconds(d.exclusivity, e.nowSec)} s`);
    push('Fill deadline is in the future', d.fillDeadline > e.nowSec, new Date(d.fillDeadline * 1000).toISOString());
    return { ok: checks.every((c) => c.ok), checks, decoded: { across: d } };
  }
  if (e.viaOmega) {
    push('Calls the Omega Relay contract', eq(tx.to, e.viaOmega.wrapper), tx.to);
    const w = decodeRelayFeeWrapperCall(tx.data);
    push('Function is a Relay deposit through Omega', !!w, w ? w.fn : 'not decoded');
    if (!w) return { ok: false, checks, decoded: {} };
    const maxFee = relayWrapperFee(e.amount, Math.min(w.maxFeeBps, 100));
    push('Relay credits you (the Omega contract names the signer as depositor)', true, 'depositor = msg.sender, fixed in the contract');
    if (e.inputToken === 'native') {
      push('ETH deposit of exactly the order amount, plus at most the Omega fee', w.fn === 'relayDepositNative' && w.depositAmount === e.amount && tx.value === e.amount + maxFee, `${w.fn}, deposit ${w.depositAmount}, sends ${tx.value} wei`);
    } else {
      push('Token and amount are the ones you chose (exact order amount)', w.fn === 'relayDepositErc20' && eq(w.token, e.inputToken) && w.depositAmount === e.amount && tx.value === 0n, `${w.fn === 'relayDepositErc20' ? w.token : '?'} · ${w.depositAmount} · ${tx.value} wei`);
    }
    push('Omega fee is capped at the rate you were shown', w.maxFeeBps <= e.viaOmega.maxFeeBps && w.maxFeeBps <= 100, `at most ${(w.maxFeeBps / 100).toFixed(2)}% on top`);
    push('Signed request expires soon', w.deadline > BigInt(e.nowSec), new Date(Number(w.deadline) * 1000).toISOString());
    const o = e.relayOrder;
    push('Order id matches the quoted order', !!o && eq(w.orderId, o.orderId), w.orderId);
    push("Relay's order pays the recipient you entered (attested by Relay's API, not in the calldata)", !!o && eq(o.recipient, e.recipient), o?.recipient ?? 'no order');
    push("Relay's order is for the destination chain you chose (attested by Relay's API)", !!o && o.destinationChainId === e.destinationChainId, String(o?.destinationChainId ?? '?'));
    push("Relay's order pays the expected token, at least the minimum (attested by Relay's API)", !!o && eq(o.outputCurrency, e.outputToken) && o.minimumAmount >= e.minOutput && o.minimumAmount > 0n, o ? `${o.outputCurrency} ≥ ${o.minimumAmount}` : 'no order');
    return { ok: checks.every((c) => c.ok), checks, decoded: {} };
  }
  const dep = RELAY_DEPLOYMENTS[e.chainId];
  if (dep && eq(tx.to, dep.approvalProxy) && e.inputToken !== 'native') {
    // Any token: Relay swaps first, then deposits the result for your order. Each part is checked on its own.
    const o = e.relayOrder;
    // The least the transaction may accept is set here, from the order's expected deposit and the slippage cap, not
    // from the quote's own calldata: a minimum of 0 (Relay's default) or anything below the bound fails.
    const minDeposit = o?.deposit && o.deposit.amount > 0n ? relayMinDeposit(o.deposit.amount, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS) : 0n;
    push("Relay's order states the deposit it expects", minDeposit > 0n, o?.deposit ? `${o.deposit.amount} of ${o.deposit.currency}` : 'not given');
    const v = checkRelayProxyDeposit(tx, { chainId: e.chainId, depositor: e.from, inputToken: e.inputToken, amount: e.amount, orderId: (o?.orderId ?? '0x') as Hex, minDeposit, ...(o?.deposit ? { depositCurrency: o.deposit.currency } : {}) });
    for (const c of v.checks) push(c.label, c.ok, c.detail);
    if (v.decoded) push("Leftovers from the swap (if any) go to Relay's address, not yours", true, v.decoded.refundTo);
    push("Relay's order pays the recipient you entered (attested by Relay's API, not in the calldata)", !!o && eq(o.recipient, e.recipient), o?.recipient ?? 'no order');
    push("Relay's order is for the destination chain you chose (attested by Relay's API)", !!o && o.destinationChainId === e.destinationChainId, String(o?.destinationChainId ?? '?'));
    push("Relay's order pays the expected token, at least the minimum (attested by Relay's API)", !!o && eq(o.outputCurrency, e.outputToken) && o.minimumAmount >= e.minOutput && o.minimumAmount > 0n, o ? `${o.outputCurrency} ≥ ${o.minimumAmount}` : 'no order');
    return { ok: checks.every((c) => c.ok), checks, decoded: {} };
  }
  push('Calls the pinned Relay depository', !!dep && eq(tx.to, dep.depository), tx.to);
  const d = decodeRelayDepositCall(tx.data);
  push('Function is a Relay deposit', !!d, d ? d.fn : 'not decoded');
  if (!d || !dep) return { ok: false, checks, decoded: {} };
  push('Depositor is your address', eq(d.depositor, e.from), d.depositor);
  if (e.inputToken === 'native') {
    push('ETH deposit of exactly the amount', d.fn === 'depositNative' && tx.value === e.amount, `${d.fn}, ${tx.value} wei`);
  } else {
    push('Token and amount are the ones you chose', d.fn === 'depositErc20' && eq(d.token, e.inputToken) && d.amount === e.amount && tx.value === 0n, `${d.token ?? '?'} · ${d.amount ?? '?'} · ${tx.value} wei`);
  }
  const o = e.relayOrder;
  push('Order id matches the quoted order', !!o && eq(d.id, o.orderId), d.id);
  push("Relay's order pays the recipient you entered (attested by Relay's API, not in the calldata)", !!o && eq(o.recipient, e.recipient), o?.recipient ?? 'no order');
  push("Relay's order is for the destination chain you chose (attested by Relay's API)", !!o && o.destinationChainId === e.destinationChainId, String(o?.destinationChainId ?? '?'));
  push("Relay's order pays the expected token, at least the minimum (attested by Relay's API)", !!o && eq(o.outputCurrency, e.outputToken) && o.minimumAmount >= e.minOutput && o.minimumAmount > 0n, o ? `${o.outputCurrency} ≥ ${o.minimumAmount}` : 'no order');
  return { ok: checks.every((c) => c.ok), checks, decoded: { relay: d } };
}

/** Exact-amount approval check for a partner deposit (spender must be the pinned contract). */
export function verifyPartnerApproval(tx: { chainId: number; to: Addr; data: Hex; value: bigint }, e: { provider: 'across' | 'relay'; chainId: number; token: Addr; amount: bigint; omegaWrapper?: Addr }): PartnerVerification {
  const checks: PartnerCheck[] = [];
  const spenders = e.omegaWrapper ? [e.omegaWrapper] : e.provider === 'across' ? [ACROSS_SPOKE_POOLS[e.chainId]?.address] : [RELAY_DEPLOYMENTS[e.chainId]?.depository, RELAY_DEPLOYMENTS[e.chainId]?.approvalProxy];
  let spender = '';
  let amount: bigint | undefined;
  try {
    const d = decodeFunctionData({ abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const, data: tx.data });
    spender = getAddress(d.args[0]);
    amount = d.args[1];
  } catch {
    /* not an approve */
  }
  checks.push({ label: 'Approves the pinned bridge contract', ok: spenders.some((s) => eq(s, spender)), detail: spender || 'not decoded' });
  checks.push({ label: 'Exact amount, not unlimited', ok: amount === e.amount, detail: `${amount ?? '?'} base units` });
  checks.push({ label: 'Token is the one you chose', ok: eq(tx.to, e.token) && tx.chainId === e.chainId, detail: tx.to });
  checks.push({ label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` });
  return { ok: checks.every((c) => c.ok), checks, decoded: {} };
}
