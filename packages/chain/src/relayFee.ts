/**
 * Omega Relay fee wrapper (contracts/src/fees/OmegaRelayFeeWrapper.sol, add-on; docs/relay-fee.md).
 *
 * Relay credits a deposit to the `depositor` ARGUMENT (checked against the live depository on a fork), and its order
 * (recipient, destination, output, refund address) is bound to the deposit only by the order id and the exact amount.
 * The wrapper therefore deposits EXACTLY the amount Relay quoted the order for, names the user as depositor, and takes
 * the Omega fee (governed product BRIDGE_FAST) ON TOP: total = deposit + floor(deposit × bps / 10 000).
 *
 * App flow when the wrapper is deployed (`omegaDeployment(4663, 'relayFeeWrapper')`):
 *   1. split the user's amount: `splitRelayAmount(gross, bps)` → deposit (what Relay is quoted for) + fee;
 *   2. quote Relay for `deposit` with NO app fee (relay.ts `quoteRelay` validates the order against the request);
 *   3. build the wrapper call from the validated quote (`buildRelayDepositViaOmega`), never Relay's own deposit step;
 *   4. ERC-20: one exact approval of deposit + fee at the signed max rate to the wrapper (never unlimited).
 * Until the wrapper is deployed the apps keep today's behaviour: Relay routes carry no Omega fee.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, parseAbi, type Hex } from 'viem';
import { omegaDeployment } from './deployments.ts';
import type { PartnerCall } from './across.ts';
import type { RelayQuote } from './relay.ts';

type Addr = `0x${string}`;

export const OMEGA_RELAY_FEE_WRAPPER_ABI = parseAbi([
  'function depositNative(bytes32 orderId, uint256 depositAmount, uint16 maxFeeBps, uint64 deadline) payable returns (uint256 fee)',
  'function depositErc20(address token, uint256 depositAmount, bytes32 orderId, uint16 maxFeeBps, uint64 deadline) returns (uint256 fee)',
  'function quoteFee(uint256 depositAmount) view returns (uint256 fee, uint16 bps, uint256 total)',
  'function DEPOSITORY() view returns (address)',
  'event RelayDepositViaOmega(address indexed depositor, bytes32 indexed orderId, address indexed token, uint256 depositAmount, uint256 fee, uint16 bps)',
]);

/** The deployed Omega Relay fee wrapper on `chainId`, if any (add-on deployments file `relayfee.json`). */
export function relayFeeWrapperAddress(chainId: number): Addr | undefined {
  return omegaDeployment(chainId, 'relayFeeWrapper') as Addr | undefined;
}

const checkBps = (b: number) => {
  if (!Number.isInteger(b) || b < 0 || b > 100) throw new Error('Omega fees are 0..100 bps');
};

/** fee on top of a Relay deposit, as the wrapper computes it: floor(deposit × bps / 10 000). */
export function relayWrapperFee(depositAmount: bigint, bps: number): bigint {
  checkBps(bps);
  if (depositAmount < 0n) throw new Error('amount must not be negative');
  return (depositAmount * BigInt(bps)) / 10_000n;
}

/**
 * Split what the user wants to spend (`gross`) into the Relay deposit and the Omega fee on top, so that
 * deposit + fee ≤ gross and the deposit is as large as possible. Relay is then quoted for `deposit`.
 */
export function splitRelayAmount(gross: bigint, bps: number): { deposit: bigint; fee: bigint; total: bigint } {
  checkBps(bps);
  if (gross <= 0n) throw new Error('amount must be positive');
  let deposit = (gross * 10_000n) / (10_000n + BigInt(bps));
  // Floors can leave room for one more unit; never go above gross.
  while (deposit + 1n + relayWrapperFee(deposit + 1n, bps) <= gross) deposit += 1n;
  while (deposit > 0n && deposit + relayWrapperFee(deposit, bps) > gross) deposit -= 1n;
  if (deposit <= 0n) throw new Error('amount too small');
  const fee = relayWrapperFee(deposit, bps);
  return { deposit, fee, total: deposit + fee };
}

export interface RelayDepositViaOmega {
  /** Exact approval of deposit + max fee to the wrapper (ERC-20 only). */
  approve?: PartnerCall;
  deposit: PartnerCall;
  /** Fee at the signed max rate (what the wallet can be charged at most; less is returned / not pulled). */
  maxFee: bigint;
  depositAmount: bigint;
}

/**
 * The wrapper call for a validated Relay quote (relay.ts `relayQuoteFromResponse`), whose request amount is the
 * deposit (not the gross amount) and which carries no Relay app fee. ETH: msg.value = deposit + fee at `maxFeeBps`
 * (any excess is returned by the contract). ERC-20: approval of exactly that amount.
 */
export function buildRelayDepositViaOmega(q: RelayQuote, wrapper: Addr | undefined, maxFeeBps: number, deadline: bigint): RelayDepositViaOmega {
  checkBps(maxFeeBps);
  if (!wrapper || /^0x0{40}$/i.test(wrapper)) throw new Error('The Omega Relay contract is not deployed on this chain');
  if (q.fees.app > 0n || q.appFee) throw new Error('Relay quotes used through the Omega Relay contract must carry no Relay app fee');
  if (!/^0x[0-9a-fA-F]{64}$/.test(q.orderId) || /^0x0{64}$/.test(q.orderId)) throw new Error('Relay order id is missing');
  if (q.inputAmount <= 0n) throw new Error('amount must be positive');
  if (q.proxy) throw new Error('Relay swap-and-deposit quotes cannot go through the Omega Relay contract');
  const to = getAddress(wrapper) as Addr;
  const chainId = q.request.originChainId;
  const maxFee = relayWrapperFee(q.inputAmount, maxFeeBps);
  if (q.inputToken === 'native') {
    const data = encodeFunctionData({ abi: OMEGA_RELAY_FEE_WRAPPER_ABI, functionName: 'depositNative', args: [q.orderId, q.inputAmount, maxFeeBps, deadline] });
    return { deposit: { chainId, to, data, value: q.inputAmount + maxFee }, maxFee, depositAmount: q.inputAmount };
  }
  const token = getAddress(q.inputToken) as Addr;
  const data = encodeFunctionData({ abi: OMEGA_RELAY_FEE_WRAPPER_ABI, functionName: 'depositErc20', args: [token, q.inputAmount, q.orderId, maxFeeBps, deadline] });
  const approve = { chainId, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [to, q.inputAmount + maxFee] }), value: 0n };
  return { approve, deposit: { chainId, to, data, value: 0n }, maxFee, depositAmount: q.inputAmount };
}

export type DecodedRelayFeeWrapperCall =
  | { fn: 'relayDepositNative'; orderId: Hex; depositAmount: bigint; maxFeeBps: number; deadline: bigint }
  | { fn: 'relayDepositErc20'; token: Addr; orderId: Hex; depositAmount: bigint; maxFeeBps: number; deadline: bigint };

/** Decode a wrapper call by its exact shape (selectors differ from the Relay depository's own). Null otherwise. */
export function decodeRelayFeeWrapperCall(data: Hex): DecodedRelayFeeWrapperCall | null {
  let d: { functionName: string; args?: readonly unknown[] };
  try {
    d = decodeFunctionData({ abi: OMEGA_RELAY_FEE_WRAPPER_ABI, data }) as typeof d;
  } catch {
    return null;
  }
  const a = (d.args ?? []) as readonly any[];
  if (d.functionName === 'depositNative') return { fn: 'relayDepositNative', orderId: a[0], depositAmount: a[1], maxFeeBps: Number(a[2]), deadline: BigInt(a[3]) };
  if (d.functionName === 'depositErc20') return { fn: 'relayDepositErc20', token: String(a[0]).toLowerCase() as Addr, depositAmount: a[1], orderId: a[2], maxFeeBps: Number(a[3]), deadline: BigInt(a[4]) };
  return null;
}

/** True when `to` is the deployed Omega Relay fee wrapper on `chainId`. */
export function isOmegaRelayFeeWrapper(chainId: number, to: string): boolean {
  const w = relayFeeWrapperAddress(chainId);
  return !!w && w.toLowerCase() === to.toLowerCase();
}
