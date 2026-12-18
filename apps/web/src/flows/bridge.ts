/**
 * Canonical bridge (Robinhood Chain ↔ Ethereum): build, analyze and track every step the user signs in their own wallet.
 *
 *   deposit ETH      Inbox.depositEth()                         on Ethereum
 *   deposit ERC-20   token.approve(gateway, amount) + L1GatewayRouter.outboundTransfer   on Ethereum
 *   redeem           ArbRetryableTx.redeem(ticketId)            on Robinhood Chain (only if auto-redeem failed)
 *   withdraw         ArbSys.withdrawEth(recipient)              on Robinhood Chain
 *   claim            Outbox.executeTransaction(proof, ...)      on Ethereum, after the challenge period
 *
 * Addresses come only from the verified registry in @omega/chain (canonicalBridgeDeployment); an environment without
 * a verified deployment gets no bridge transaction at all. Partner bridges (Across, Relay) have their own adapters.
 */
import { decodeFunctionData, keccak256, type Hex } from 'viem';
import {
  ARBSYS_ABI,
  ARBSYS_ADDRESS,
  ARB_RETRYABLE_TX,
  buildDepositEth,
  buildErc20Deposit,
  buildGatewayApprove,
  CANONICAL_BRIDGE_INFO,
  CANONICAL_CHALLENGE_PERIOD_SECONDS,
  canonicalBridgeDeployment,
  canonicalWithdrawalEvents,
  confirmPeriodSeconds,
  buildCanonicalWithdrawEthViaOmega,
  buildDirectFeeTransfer,
  buildL1DepositErc20ViaOmega,
  buildL1DepositEthViaOmega,
  buildWrapperApproval,
  createCanonicalBridgeAdapter,
  decodeFeeWrapperCall,
  earliestClaimTime,
  feeDeadline,
  isOmegaFeeWrapper,
  wrapperFee,
  type RetryableGasParams,
  getReadableChain,
  PARTNER_BRIDGES,
  type BuiltCall,
  type CanonicalBridgeDeployment,
  type CanonicalWithdrawalObservation,
  type Erc20DepositQuote,
  type ReadClient,
} from '@omega/chain';
import { analyzeTransaction, decodeCalldata, type AnalysisReport } from '@omega/security';
import type { Material, TxEvent } from '@omega/domain';
import type { BuiltTx, ReviewCheck } from './swap.ts';
import type { Environment } from '../state/settings.ts';

export { CANONICAL_BRIDGE_INFO, PARTNER_BRIDGES };

/** The verified deployment for an environment, or null (UI shows the canonical bridge as unavailable). */
export function bridgeFor(env: Environment): CanonicalBridgeDeployment | null {
  if (env === 'mainnet') return canonicalBridgeDeployment(4663) ?? null;
  if (env === 'testnet') return canonicalBridgeDeployment(46630) ?? null;
  return null;
}

export function chainName(id: number): string {
  return getReadableChain(id)?.name ?? `chain ${id}`;
}

/** Plain-language challenge period for a deployment (from Rollup.confirmPeriodBlocks, verified on-chain). */
export function challengeText(d: CanonicalBridgeDeployment): string {
  const s = confirmPeriodSeconds(d);
  if (s >= 86_400) return `about ${(s / 86_400).toFixed(1)} days (${d.confirmPeriodBlocks.toLocaleString('en-US')} ${chainName(d.l1ChainId)} blocks)`;
  return `about ${Math.max(1, Math.round(s / 60))} minutes (${d.confirmPeriodBlocks} ${chainName(d.l1ChainId)} blocks) plus the time until the next assertion is confirmed`;
}

export function claimSteps(d: CanonicalBridgeDeployment): string[] {
  return [
    `Wait out the safety period: ${challengeText(d)}. We check the real status on ${chainName(d.l1ChainId)}, not a timer. (The withdrawal must be in a confirmed assertion, read from the Outbox.)`,
    `Omega prepares the proof that the money is yours and shows you the collect transaction to check. (NodeInterface.constructOutboxProof on ${chainName(d.l2ChainId)}, checked against the Outbox root; Outbox.executeTransaction.)`,
    `Switch your wallet to ${chainName(d.l1ChainId)} and approve the collect step (${d.l1.outbox}). You pay a ${chainName(d.l1ChainId)} network fee.`,
    'Anyone can press collect, but the money always goes to the address you chose. If it was already collected, we won’t offer it again.',
  ];
}

/** Contract labels for the analyzer: the verified canonical-bridge addresses (docs + on-chain checks). */
export function bridgeContractInfo(d: CanonicalBridgeDeployment) {
  const known: Record<string, string> = {
    [d.l1.inbox.toLowerCase()]: 'Arbitrum Delayed Inbox (Robinhood Chain)',
    [d.l1.outbox.toLowerCase()]: 'Arbitrum Outbox (Robinhood Chain)',
    [d.l1.gatewayRouter.toLowerCase()]: 'L1 Gateway Router (Robinhood Chain)',
    [d.l2.gatewayRouter.toLowerCase()]: 'L2 Gateway Router',
    [ARBSYS_ADDRESS.toLowerCase()]: 'ArbSys precompile',
    [ARB_RETRYABLE_TX.toLowerCase()]: 'ArbRetryableTx precompile',
  };
  return (address: `0x${string}`) => {
    const name = known[address.toLowerCase()];
    return name ? { verification: 'verified' as const, name, source: 'docs/research/canonical-bridge-addresses.md' } : undefined;
  };
}

export interface BridgeStep {
  id: 'deposit_eth' | 'approve' | 'omega_fee' | 'deposit_erc20' | 'withdraw' | 'claim' | 'redeem' | 'partner_deposit' | 'xchain_open' | 'xchain_refund' | 'xchain_cancel';
  kind: 'bridge' | 'bridge_claim' | 'bridge_redeem' | 'approve';
  title: string;
  tx: BuiltTx;
  material: Material;
  analysis: AnalysisReport;
  checks: ReviewCheck[];
}

const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const toBuilt = (c: BuiltCall): BuiltTx => ({ chainId: c.chainId, to: lc(c.to), data: c.data, value: c.value });

function material(tx: BuiltTx, from: `0x${string}`, assetId: string, amount: bigint, extra: Partial<Material>): Material {
  return { chainId: tx.chainId, from: lc(from), to: tx.to, assetId, amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), providerId: CANONICAL_BRIDGE_INFO.id, ...extra };
}

function analyze(d: CanonicalBridgeDeployment, from: `0x${string}`, tx: BuiltTx, intent: Parameters<typeof analyzeTransaction>[1]['intent'], now: number): AnalysisReport {
  return analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, ...(intent ? { intent } : {}), contractInfo: bridgeContractInfo(d) });
}

// ---- deposit ETH ----
/**
 * Omega fee on the official bridge (BRIDGE_OFFICIAL), only once Omega's bridge contract is deployed on the signing
 * chain and the fee table is live. `maxFeeBps` = the rate shown in the review; the contract refuses a higher one.
 */
export interface OmegaBridgeFee {
  wrapper: `0x${string}`;
  bps: number;
}

/** ETH deposit through OmegaL1BridgeFeeWrapper: a retryable ticket to your address (needs real retryable gas). */
export function planDepositEthViaOmega(d: CanonicalBridgeDeployment, from: `0x${string}`, to: `0x${string}`, amount: bigint, gas: RetryableGasParams, omega: OmegaBridgeFee, now = Date.now()): BridgeStep {
  const c = buildL1DepositEthViaOmega(omega.wrapper, { l2Recipient: to, amount, gas, maxFeeBps: omega.bps, deadline: feeDeadline(now) });
  const tx: BuiltTx = { chainId: d.l1ChainId, to: lc(c.to), data: c.data, value: c.value };
  const w = decodeFeeWrapperCall(tx.data);
  const { fee, net } = wrapperFee(amount, omega.bps);
  const checks: ReviewCheck[] = [
    { label: `Calls the Omega official-bridge contract on ${chainName(d.l1ChainId)}`, ok: tx.to === lc(omega.wrapper) && tx.chainId === d.l1ChainId, detail: tx.to },
    { label: `Recipient on ${chainName(d.l2ChainId)} is the one you entered`, ok: w?.fn === 'depositEth' && w.l2Recipient === lc(to), detail: w?.fn === 'depositEth' ? w.l2Recipient : 'not decoded' },
    { label: 'Omega fee is capped at the rate shown', ok: w?.fn === 'depositEth' && w.maxFeeBps === omega.bps, detail: `${fee} wei (${(omega.bps / 100).toFixed(2)}%), ${net} wei bridged` },
    { label: 'ETH sent equals the amount plus the retryable gas', ok: tx.value === amount + gas.maxSubmissionCost + gas.gasLimit * gas.maxFeePerGas, detail: `${tx.value} wei` },
  ];
  return { id: 'deposit_eth', kind: 'bridge', title: `Deposit ETH to ${chainName(d.l2ChainId)} (through Omega)`, tx, checks, analysis: analyze(d, from, tx, { kind: 'other', recipient: lc(to), amount }, now), material: material(tx, from, `${d.l1ChainId}:native`, amount, { destinationChainId: d.l2ChainId, recipient: lc(to) }) };
}

export function planDepositEth(d: CanonicalBridgeDeployment, from: `0x${string}`, amount: bigint, now = Date.now()): BridgeStep {
  const tx = toBuilt(buildDepositEth(d.l2ChainId, amount));
  const dec = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = [
    { label: `Calls the verified Delayed Inbox on ${chainName(d.l1ChainId)}`, ok: tx.to === lc(d.l1.inbox) && tx.chainId === d.l1ChainId, detail: tx.to },
    { label: 'Function is depositEth()', ok: dec.kind === 'bridge' && dec.functionName === 'depositEth', detail: dec.functionName ?? 'not decoded' },
    { label: 'Sends exactly the amount', ok: tx.value === amount, detail: `${tx.value} wei` },
  ];
  return { id: 'deposit_eth', kind: 'bridge', title: `Deposit ETH to ${chainName(d.l2ChainId)}`, tx, checks, analysis: analyze(d, from, tx, { kind: 'other', amount }, now), material: material(tx, from, `${d.l1ChainId}:native`, amount, { destinationChainId: d.l2ChainId, recipient: lc(from) }) };
}

// ---- deposit ERC-20 ----
/**
 * ERC-20 deposit. With `omega` (Omega's contract deployed on Ethereum, live fee table):
 *   - standard-gateway tokens go through OmegaL1BridgeFeeWrapper (approve the Omega contract, one deposit call);
 *   - other gateways (WETH, custom) use the direct deposit plus a separate fee transfer to `omega.feeSink`, sent first.
 */
export function planErc20Deposit(d: CanonicalBridgeDeployment, from: `0x${string}`, to: `0x${string}`, amount: bigint, q: Erc20DepositQuote, now = Date.now(), omega?: OmegaBridgeFee & { feeSink?: `0x${string}` }): BridgeStep[] {
  if (omega && omega.bps > 0 && q.gatewayKind === 'erc20') return planErc20DepositViaOmega(d, from, to, amount, q, omega, now);
  const steps: BridgeStep[] = [];
  const token = lc(q.l1Token);
  const feeNow = omega && omega.bps > 0 && omega.feeSink ? wrapperFee(amount, omega.bps).fee : 0n;
  if (omega && feeNow > 0n) {
    const c = buildDirectFeeTransfer(d.l1ChainId, omega.feeSink, { asset: q.l1Token, fee: feeNow, product: 'BRIDGE_OFFICIAL' });
    const tx: BuiltTx = { chainId: d.l1ChainId, to: lc(c.to), data: c.data, value: 0n };
    const dec = decodeCalldata(tx.to, tx.data, tx.value);
    const checks: ReviewCheck[] = [
      { label: 'Pays exactly the Omega fee shown', ok: dec.kind === 'erc20_transfer' && dec.amount === feeNow, detail: `${dec.amount ?? '?'} base units (${(omega.bps / 100).toFixed(2)}%)` },
      { label: 'Goes to the Omega fee address on Ethereum', ok: dec.recipient === lc(omega.feeSink!), detail: dec.recipient ?? 'not decoded' },
    ];
    steps.push({ id: 'omega_fee', kind: 'approve', title: 'Pay the Omega fee', tx, checks, analysis: analyze(d, from, tx, { kind: 'transfer', token, recipient: lc(omega.feeSink!), amount: feeNow }, now), material: material(tx, from, `${d.l1ChainId}:${token}`, feeNow, { recipient: lc(omega.feeSink!) }) });
    amount -= feeNow;
  }
  if (q.allowance < amount) {
    const tx = toBuilt(buildGatewayApprove(d.l2ChainId, { l1Token: q.l1Token, gateway: q.gateway, amount }));
    const dec = decodeCalldata(tx.to, tx.data, tx.value);
    const checks: ReviewCheck[] = [
      { label: 'Approves the verified canonical gateway the router named', ok: dec.kind === 'erc20_approve' && dec.spender === lc(q.gateway), detail: dec.spender ?? 'not decoded' },
      { label: 'Exact amount, not unlimited', ok: dec.amount === amount, detail: `${dec.amount ?? '?'} base units` },
      { label: 'Token is the one you entered', ok: tx.to === token, detail: token },
    ];
    steps.push({ id: 'approve', kind: 'approve', title: 'Approve exactly the deposit amount', tx, checks, analysis: analyze(d, from, tx, { kind: 'approve', spender: lc(q.gateway), token, amount }, now), material: material(tx, from, `${d.l1ChainId}:${token}`, amount, { recipient: lc(q.gateway) }) });
  }
  const tx = toBuilt(buildErc20Deposit(d.l2ChainId, { l1Token: q.l1Token, to, amount, fees: q.fees }));
  const dec = decodeCalldata(tx.to, tx.data, tx.value);
  const args = decodeFunctionData({ abi: [{ type: 'function', name: 'outboundTransfer', stateMutability: 'payable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }], outputs: [{ type: 'bytes' }] }] as const, data: tx.data }).args;
  const checks: ReviewCheck[] = [
    { label: `Calls the verified L1 Gateway Router on ${chainName(d.l1ChainId)}`, ok: tx.to === lc(d.l1.gatewayRouter) && tx.chainId === d.l1ChainId, detail: tx.to },
    { label: 'Token, recipient and amount are the ones you entered', ok: dec.token === token && dec.recipient === lc(to) && dec.amount === amount, detail: `${dec.token} → ${dec.recipient}, ${dec.amount}` },
    { label: 'ETH sent equals submission fee + gas limit × fee per gas', ok: tx.value === q.fees.maxSubmissionCost + args[3] * args[4], detail: `${tx.value} wei` },
    { label: 'Gas values are real estimates (not the 1-wei probe values)', ok: args[3] > 1n && args[4] > 1n, detail: `${args[3]} gas × ${args[4]} wei` },
  ];
  steps.push({ id: 'deposit_erc20', kind: 'bridge', title: `Deposit the token to ${chainName(d.l2ChainId)}`, tx, checks, analysis: analyze(d, from, tx, { kind: 'transfer', token, recipient: lc(to), amount }, now), material: material(tx, from, `${d.l1ChainId}:${token}`, amount, { destinationChainId: d.l2ChainId, recipient: lc(to) }) });
  return steps;
}

function planErc20DepositViaOmega(d: CanonicalBridgeDeployment, from: `0x${string}`, to: `0x${string}`, amount: bigint, q: Erc20DepositQuote, omega: OmegaBridgeFee, now: number): BridgeStep[] {
  const steps: BridgeStep[] = [];
  const token = lc(q.l1Token);
  const a = buildWrapperApproval(d.l1ChainId, q.l1Token, omega.wrapper, amount);
  const at: BuiltTx = { chainId: d.l1ChainId, to: lc(a.to), data: a.data, value: 0n };
  const adec = decodeCalldata(at.to, at.data, at.value);
  steps.push({ id: 'approve', kind: 'approve', title: 'Approve exactly the deposit amount for the Omega bridge contract', tx: at, checks: [
    { label: 'Approves the Omega official-bridge contract', ok: adec.kind === 'erc20_approve' && adec.spender === lc(omega.wrapper), detail: adec.spender ?? 'not decoded' },
    { label: 'Exact amount, not unlimited', ok: adec.amount === amount, detail: `${adec.amount ?? '?'} base units` },
  ], analysis: analyze(d, from, at, { kind: 'approve', spender: lc(omega.wrapper), token, amount }, now), material: material(at, from, `${d.l1ChainId}:${token}`, amount, { recipient: lc(omega.wrapper) }) });
  const c = buildL1DepositErc20ViaOmega(omega.wrapper, { l1Token: q.l1Token, amount, l2Recipient: to, gas: q.fees, maxFeeBps: omega.bps, deadline: feeDeadline(now) });
  const tx: BuiltTx = { chainId: d.l1ChainId, to: lc(c.to), data: c.data, value: c.value };
  const w = decodeFeeWrapperCall(tx.data);
  steps.push({ id: 'deposit_erc20', kind: 'bridge', title: `Deposit the token to ${chainName(d.l2ChainId)} (through Omega)`, tx, checks: [
    { label: `Calls the Omega official-bridge contract on ${chainName(d.l1ChainId)}`, ok: tx.to === lc(omega.wrapper), detail: tx.to },
    { label: 'Token, recipient and amount are the ones you entered', ok: w?.fn === 'depositErc20' && w.l1Token === token && w.l2Recipient === lc(to) && w.amount === amount, detail: w?.fn === 'depositErc20' ? `${w.l1Token} → ${w.l2Recipient}, ${w.amount}` : 'not decoded' },
    { label: 'Omega fee is capped at the rate shown', ok: w?.fn === 'depositErc20' && w.maxFeeBps === omega.bps, detail: `${(omega.bps / 100).toFixed(2)}%` },
  ], analysis: analyze(d, from, tx, { kind: 'transfer', token, recipient: lc(to), amount }, now), material: material(tx, from, `${d.l1ChainId}:${token}`, amount, { destinationChainId: d.l2ChainId, recipient: lc(to) }) });
  return steps;
}

// ---- withdraw (L2) ----
export function buildWithdrawEth(amount: bigint, recipient: `0x${string}`, chainId = 4663): BuiltTx {
  const t = createCanonicalBridgeAdapter().buildSourceTx({ asset: 'native', amount, recipient });
  return { chainId, to: t.to, data: t.data, value: t.value };
}

export function withdrawMaterial(from: `0x${string}`, tx: BuiltTx, recipient: `0x${string}`): Material {
  const l1 = canonicalBridgeDeployment(tx.chainId)?.l1ChainId ?? 1;
  return { chainId: tx.chainId, destinationChainId: l1, from: lc(from), to: tx.to, assetId: `${tx.chainId}:native`, amountRaw: tx.value.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), recipient: lc(recipient), providerId: CANONICAL_BRIDGE_INFO.id };
}

export function planWithdrawEth(d: CanonicalBridgeDeployment, from: `0x${string}`, recipient: `0x${string}`, amount: bigint, now = Date.now(), omega?: OmegaBridgeFee): BridgeStep {
  if (omega && omega.bps > 0) {
    const c = buildCanonicalWithdrawEthViaOmega(d.l2ChainId, omega.wrapper, { l1Recipient: recipient, amount, maxFeeBps: omega.bps, deadline: feeDeadline(now) });
    const tx: BuiltTx = { chainId: d.l2ChainId, to: lc(c.to), data: c.data, value: c.value };
    const dec = decodeCalldata(tx.to, tx.data, tx.value);
    const { fee, net } = wrapperFee(amount, omega.bps);
    const checks: ReviewCheck[] = [
      { label: 'Calls the Omega official-bridge contract', ok: tx.to === lc(omega.wrapper), detail: tx.to },
      { label: `Recipient on ${chainName(d.l1ChainId)} is the one you entered`, ok: dec.recipient === lc(recipient), detail: dec.recipient ?? 'not decoded' },
      { label: 'Sends exactly the amount (Omega fee included)', ok: tx.value === amount, detail: `${tx.value} wei` },
      { label: 'Omega fee is capped at the rate shown', ok: dec.args.omegaMaxFeeBps === omega.bps, detail: `${fee} wei (${(omega.bps / 100).toFixed(2)}%), ${net} wei bridged` },
    ];
    return { id: 'withdraw', kind: 'bridge', title: `Withdraw ETH to ${chainName(d.l1ChainId)} (through Omega)`, tx, checks, analysis: analyze(d, from, tx, { kind: 'other', recipient: lc(recipient), amount }, now), material: withdrawMaterial(from, tx, recipient) };
  }
  const tx = buildWithdrawEth(amount, lc(recipient), d.l2ChainId);
  const dec = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = [
    { label: 'Calls the ArbSys precompile (0x…64)', ok: tx.to === ARBSYS_ADDRESS, detail: tx.to },
    { label: `Recipient on ${chainName(d.l1ChainId)} is the one you entered`, ok: dec.recipient === lc(recipient), detail: dec.recipient ?? 'not decoded' },
    { label: 'Sends exactly the amount', ok: tx.value === amount, detail: `${tx.value} wei` },
  ];
  return { id: 'withdraw', kind: 'bridge', title: `Withdraw ETH to ${chainName(d.l1ChainId)}`, tx, checks, analysis: analyze(d, from, tx, { kind: 'other', recipient: lc(recipient), amount }, now), material: withdrawMaterial(from, tx, recipient) };
}

// ---- claim (L1) and redeem (L2) ----
export function planClaim(d: CanonicalBridgeDeployment, from: `0x${string}`, call: BuiltCall, m: { destination: `0x${string}`; callvalue: bigint; position: bigint }, now = Date.now()): BridgeStep {
  const tx = toBuilt(call);
  const dec = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = [
    { label: `Calls the verified Outbox on ${chainName(d.l1ChainId)}`, ok: tx.to === lc(d.l1.outbox) && tx.chainId === d.l1ChainId, detail: tx.to },
    { label: 'Pays out to the withdrawal recipient', ok: dec.recipient === lc(m.destination), detail: dec.recipient ?? 'not decoded' },
    { label: 'Amount and index match the withdrawal event', ok: dec.amount === m.callvalue && dec.args.index === m.position, detail: `${dec.amount} wei · index ${String(dec.args.index)}` },
    { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
  ];
  return { id: 'claim', kind: 'bridge_claim', title: `Claim on ${chainName(d.l1ChainId)}`, tx, checks, analysis: analyze(d, from, tx, { kind: 'other', recipient: lc(m.destination), amount: m.callvalue }, now), material: material(tx, from, `${d.l1ChainId}:native`, m.callvalue, { recipient: lc(m.destination) }) };
}

export function planRedeem(d: CanonicalBridgeDeployment, from: `0x${string}`, call: BuiltCall, ticketId: Hex, now = Date.now()): BridgeStep {
  const tx = toBuilt(call);
  const dec = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = [
    { label: 'Calls the ArbRetryableTx precompile (0x…6E)', ok: tx.to === lc(ARB_RETRYABLE_TX) && tx.chainId === d.l2ChainId, detail: tx.to },
    { label: 'Redeems the ticket computed from your deposit', ok: String(dec.args.ticketId).toLowerCase() === ticketId.toLowerCase(), detail: ticketId },
    { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
  ];
  return { id: 'redeem', kind: 'bridge_redeem', title: 'Redeem the deposit ticket', tx, checks, analysis: analyze(d, from, tx, { kind: 'other' }, now), material: material(tx, from, `${d.l2ChainId}:native`, 0n, {}) };
}

// ---- legacy L2-side withdrawal tracker (challenge timer from chain data) ----
/** Decode a transaction input as ArbSys.withdrawEth; returns the destination or null. */
export function decodeWithdrawEth(to: string | null | undefined, input: Hex, chainId = 4663): `0x${string}` | null {
  // Through the Omega official-bridge contract: the L2ToL1Tx names the contract as caller and you as destination.
  if (to && isOmegaFeeWrapper(chainId, to)) {
    const w = decodeFeeWrapperCall(input);
    return w?.fn === 'withdrawEth' ? w.l1Recipient : null;
  }
  if (!to || to.toLowerCase() !== ARBSYS_ADDRESS) return null;
  try {
    const d = decodeFunctionData({ abi: ARBSYS_ABI, data: input });
    return d.functionName === 'withdrawEth' ? (String(d.args[0]).toLowerCase() as `0x${string}`) : null;
  } catch {
    return null;
  }
}

export type WithdrawalPhase = 'not_found' | 'not_a_withdrawal' | 'pending' | 'reverted' | 'awaiting_finality' | 'challenge_period' | 'claim_required' | 'claimed';

export interface WithdrawalStatus {
  phase: WithdrawalPhase;
  txHash: Hex;
  destination?: `0x${string}`;
  amount?: bigint;
  l2Block?: bigint;
  includedAt?: bigint;
  claimAfter?: bigint;
  finalizedBlock?: bigint;
  events: TxEvent[];
  /** Fraction of the challenge period elapsed, in basis points (0..10000). */
  progressBps: number;
  observedAt: number;
  provider: string;
  /** This L2-only reader does not read Ethereum; the claim state comes from observeWithdrawalClaim. */
  l1Known: false;
}

export async function observeWithdrawal(rc: ReadClient, txHash: Hex, nowMs = Date.now()): Promise<WithdrawalStatus> {
  const base = { txHash, events: [] as TxEvent[], progressBps: 0, observedAt: nowMs, provider: rc.provider, l1Known: false as const };
  const tx = await rc.client.getTransaction({ hash: txHash }).catch(() => undefined);
  if (!tx) return { ...base, phase: 'not_found' };
  const destination = decodeWithdrawEth(tx.to, tx.input);
  if (!destination) return { ...base, phase: 'not_a_withdrawal' };
  const receipt = await rc.client.getTransactionReceipt({ hash: txHash }).catch(() => undefined);
  if (!receipt) return { ...base, phase: 'pending', destination, amount: tx.value };
  const block = await rc.client.getBlock({ blockNumber: receipt.blockNumber });
  const finalized = await rc.client.getBlock({ blockTag: 'finalized' }).catch(() => undefined);
  const now = BigInt(Math.floor(nowMs / 1000));
  const obs: CanonicalWithdrawalObservation = {
    l2TxHash: txHash,
    l2Reverted: receipt.status === 'reverted',
    l2Finalized: finalized ? receipt.blockNumber <= finalized.number : false,
    ...(finalized ? { l2FinalizedBlock: receipt.blockNumber } : {}),
    l2IncludedAt: block.timestamp,
    now,
  };
  const events = canonicalWithdrawalEvents(obs);
  const claimAfter = earliestClaimTime(block.timestamp);
  const elapsed = now > block.timestamp ? now - block.timestamp : 0n;
  const progressBps = Number(elapsed >= BigInt(CANONICAL_CHALLENGE_PERIOD_SECONDS) ? 10_000n : (elapsed * 10_000n) / BigInt(CANONICAL_CHALLENGE_PERIOD_SECONDS));
  const last = events[events.length - 1]?.type;
  const phase: WithdrawalPhase = obs.l2Reverted ? 'reverted' : !obs.l2Finalized ? 'awaiting_finality' : last === 'CLAIM_REQUIRED' ? 'claim_required' : 'challenge_period';
  return { ...base, phase, destination, amount: tx.value, l2Block: receipt.blockNumber, includedAt: block.timestamp, claimAfter, ...(finalized ? { finalizedBlock: finalized.number } : {}), events, progressBps };
}

export const PHASE_TEXT: Record<WithdrawalPhase, string> = {
  not_found: 'No transaction with this hash on Robinhood Chain.',
  not_a_withdrawal: 'This transaction is not an official-bridge withdrawal (ArbSys.withdrawEth, directly or through Omega).',
  pending: 'Sent, not yet included in a block.',
  reverted: 'The withdrawal reverted on Robinhood Chain. Nothing is waiting to be claimed.',
  awaiting_finality: 'Included, waiting for the batch to finalize on Ethereum.',
  challenge_period: 'Finalized on Robinhood Chain. The challenge period is running.',
  claim_required: 'The challenge period should be over. The claim state below is read from the Ethereum Outbox.',
  claimed: 'Claimed on Ethereum.',
};

export const RETRYABLE_TEXT = {
  not_yet_created: 'Not on Robinhood Chain yet. Deposits usually arrive in about 10 minutes.',
  creation_failed: 'Delivery failed on Robinhood Chain. Check the transaction in the explorer.',
  redeemed: 'Arrived on Robinhood Chain.',
  redeem_needed: 'Automatic delivery didn’t work. Your money is waiting, finish the delivery yourself before it expires.',
  expired_or_unknown: 'We can’t find this delivery any more. It may have expired, or been finished before the time range we checked.',
} as const;
