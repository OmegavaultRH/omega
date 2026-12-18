/**
 * HoodLock write flow (R-141): lock, extend, withdraw on the real HoodLock locker on Robinhood Chain 4663.
 *
 * Omega builds the calldata (@omega/chain hoodlockWrite), reads the fee / allowance / balances / lock state at one
 * block, simulates the exact transaction with eth_call from the user's address, decodes it independently with the
 * local analyzer, and cross-checks every field before the review. The user's own wallet signs (TxFlow + writeGate
 * 'hoodlock'). Approvals are exact-amount only. Omega has no role in the locker.
 *
 * Omega fee (HOODLOCK_LOCK, docs/economics/fees.md): a percentage of the locked amount, in the locked token, paid as a
 * plain exact-amount transfer to Omega's payments fee address, as its own step right before the lock (or in one wallet
 * batch with the approval and the lock when the wallet supports EIP-5792 atomic batches: hoodLockBatchRequest).
 * Charged only once that address is deployed and the fee table is live; before that the review says "None yet".
 * Extending and withdrawing have no Omega fee.
 */
import { keccak256 } from 'viem';
import {
  buildDirectFeeTransfer,
  buildHoodLockApprovalTx,
  buildHoodLockExtendTx,
  buildHoodLockLockTx,
  buildHoodLockWithdrawTx,
  checkExtendInput,
  checkLockInput,
  checkWithdrawInput,
  createHoodLockAdapter,
  decodeHoodLockCall,
  extendTerms,
  hoodLockAddress,
  HOODLOCK_PROBLEM_TEXT,
  lockTerms,
  MIN_LOCK_LEAD_SECONDS,
  readLockPlanInputs,
  simulateHoodLockTx,
  withdrawTerms,
  type HoodLock,
  type HoodLockProblem,
  type HoodLockSimulation,
  type HoodLockTerms,
  type LockPlanReads,
  omegaFeeLine,
  resolveOmegaFee,
  walletSendCallsRequest,
  type ReadClient,
} from '@omega/chain';
import { formatUnits, type JobKind, type Material } from '@omega/domain';
import { analyzeTransaction, decodeCalldata, type AnalysisReport } from '@omega/security';
import type { BuiltTx, ReviewCheck } from './swap.ts';
import { knownContract } from './swap.ts';

/** A HoodLock review is valid this long: the fee, allowance and unlock lead were checked at one block. */
export const HOODLOCK_REVIEW_TTL_MS = 5 * 60_000;

export interface HoodLockToken {
  address: `0x${string}`;
  symbol: string;
  decimals: number;
  verified: boolean;
}

export interface HoodLockStep {
  id: 'approve' | 'omega_fee' | 'lock' | 'extend' | 'withdraw';
  jobKind: JobKind;
  writeKind: 'approve' | 'hoodlock';
  title: string;
  tx: BuiltTx;
  analysis: AnalysisReport;
  checks: ReviewCheck[];
  material: Material;
}

export interface HoodLockPlan {
  action: 'lock' | 'extend' | 'withdraw';
  terms: HoodLockTerms;
  token: HoodLockToken;
  steps: HoodLockStep[];
  problems: HoodLockProblem[];
  /** Simulation of the final step (lock/extend/withdraw). Skipped for a lock until the approval is in place. */
  simulation: HoodLockSimulation;
  block: bigint;
  blockTimestamp: bigint;
  provider: string;
  createdAt: number;
  expiresAt: number;
  /** Every check passed, no pre-flight problem, and the simulation did not revert. */
  consistent: boolean;
  /** Network fee upper estimate for the final step (gas estimate × current gas price × 1.2), when it could be estimated. */
  networkFeeWei?: bigint;
  /** Omega fee line for the review ("0.10% (1.5 OMEGA)", "None yet. …", "None"). */
  omegaFeeText: string;
  /** Set when an Omega fee is charged in this plan (a step 'omega_fee'). */
  omegaFee?: { fee: bigint; bps: number; sink: `0x${string}` };
}

/** Omega fee input for a lock: live rate and the payments fee address, or deployed=false (nothing charged). */
export interface HoodLockOmegaFee {
  deployed: boolean;
  bps: number;
  sink?: `0x${string}`;
  /** The fee was already paid in an earlier plan of the same lock (re-plan after the approval). */
  alreadyPaid?: boolean;
}

/** HoodLock and the support-matrix contracts are "verified" (runtime bytecode = reference source, R-141). */
export function hoodLockContractInfo(address: `0x${string}`) {
  if (address.toLowerCase() === hoodLockAddress(4663)) return { verification: 'verified' as const, name: 'HoodLock locker (RobinhoodLocker)', source: 'runtime bytecode matches reference/RobinhoodLocker.sol' };
  return knownContract(address);
}

const lc = (a: string) => a.toLowerCase() as `0x${string}`;

function material(chainId: number, from: `0x${string}`, tx: BuiltTx, assetId: string, amount: bigint): Material {
  return { chainId, from: lc(from), to: lc(tx.to), assetId, amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), recipient: lc(tx.to) };
}

function approvalStep(chainId: number, account: `0x${string}`, token: HoodLockToken, amount: bigint, now: number): HoodLockStep {
  const locker = hoodLockAddress(chainId);
  const tx: BuiltTx = buildHoodLockApprovalTx(chainId, token.address, amount);
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'approve', spender: locker, token: token.address, amount }, contractInfo: hoodLockContractInfo });
  return {
    id: 'approve',
    jobKind: 'approve',
    writeKind: 'approve',
    title: `Approve exactly ${formatUnits(amount, token.decimals)} ${token.symbol} for HoodLock`,
    tx,
    analysis,
    checks: [
      { label: 'Spender is the HoodLock locker', ok: d.kind === 'erc20_approve' && d.spender === locker, detail: d.spender ?? 'not decoded' },
      { label: 'Exact amount, not unlimited', ok: d.amount === amount, detail: `${d.amount ?? '?'} base units` },
      { label: 'Token is the one you chose', ok: d.token === lc(token.address), detail: d.token ?? '?' },
      { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
    ],
    material: { ...material(chainId, account, tx, `${chainId}:${lc(token.address)}`, amount), recipient: locker },
  };
}

/** Pure lock plan from block-pinned reads (exported for tests). */
export function buildLockPlan(chainId: number, account: `0x${string}`, token: HoodLockToken, amount: bigint, unlockTime: bigint, reads: LockPlanReads, simulation: HoodLockSimulation, now: number, omega: HoodLockOmegaFee = { deployed: false, bps: 10 }): HoodLockPlan {
  const problems = checkLockInput({ token: token.address, amount, unlockTime, now: reads.blockTimestamp, tokenBalance: reads.tokenBalance, nativeBalance: reads.nativeBalance, fee: reads.fee });
  const steps: HoodLockStep[] = [];
  if (reads.allowance < amount) steps.push(approvalStep(chainId, account, token, amount, now));
  const fmt = (v: bigint) => `${formatUnits(v, token.decimals)} ${token.symbol}`;
  const line = omegaFeeLine({ product: 'HOODLOCK_LOCK', amount, bps: omega.bps, deployed: omega.deployed && !!omega.sink, format: fmt });
  let omegaFee: HoodLockPlan['omegaFee'];
  let omegaFeeText = line.text;
  if (omega.alreadyPaid) omegaFeeText = `${line.text}, already paid in the earlier step`;
  else if (line.charged && omega.sink) {
    omegaFee = { fee: line.fee, bps: line.bps, sink: lc(omega.sink) };
    steps.push(omegaFeeStep(chainId, account, token, omegaFee, amount, reads, now));
  }
  const tx: BuiltTx = buildHoodLockLockTx(chainId, { token: token.address, amount, unlockTime, fee: reads.fee });
  const locker = hoodLockAddress(chainId);
  const dec = decodeHoodLockCall(tx.data);
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'lock', token: token.address, amount }, contractInfo: hoodLockContractInfo });
  steps.push({
    id: 'lock',
    jobKind: 'hoodlock_lock',
    writeKind: 'hoodlock',
    title: `Lock ${token.symbol} on HoodLock`,
    tx,
    analysis,
    checks: [
      { label: 'Calls the HoodLock locker on 4663', ok: lc(tx.to) === locker && tx.chainId === 4663, detail: tx.to },
      { label: 'Token matches', ok: dec?.fn === 'lock' && dec.token === lc(token.address), detail: dec?.fn === 'lock' ? dec.token : 'not decoded' },
      { label: 'Amount matches', ok: dec?.fn === 'lock' && dec.amount === amount, detail: dec?.fn === 'lock' ? `${dec.amount} base units` : '?' },
      { label: 'Unlock time matches', ok: dec?.fn === 'lock' && dec.unlockTime === unlockTime, detail: dec?.fn === 'lock' ? `${dec.unlockTime} (unix s)` : '?' },
      { label: 'ETH sent equals the HoodLock fee read from the contract', ok: tx.value === reads.fee, detail: `${tx.value} wei · fee ${reads.fee} wei at block ${reads.block}` },
      { label: 'You become the lock owner (msg.sender)', ok: true, detail: lc(account) },
    ],
    material: material(chainId, account, tx, `${chainId}:${lc(token.address)}`, amount),
  });
  return { ...finish('lock', lockTerms(chainId, { token: token.address, amount, unlockTime, fee: reads.fee, now: reads.blockTimestamp }), token, steps, problems, simulation, reads.block, reads.blockTimestamp, reads.provider, now), omegaFeeText, ...(omegaFee ? { omegaFee } : {}) };
}

function omegaFeeStep(chainId: number, account: `0x${string}`, token: HoodLockToken, f: NonNullable<HoodLockPlan['omegaFee']>, amount: bigint, reads: LockPlanReads, now: number): HoodLockStep {
  const c = buildDirectFeeTransfer(chainId, f.sink, { asset: token.address, fee: f.fee, product: 'HOODLOCK_LOCK' });
  const tx: BuiltTx = { chainId, to: lc(c.to), data: c.data, value: 0n };
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'transfer', token: lc(token.address), recipient: f.sink, amount: f.fee }, contractInfo: hoodLockContractInfo });
  return {
    id: 'omega_fee',
    jobKind: 'transfer',
    writeKind: 'hoodlock',
    title: `Pay the Omega fee: ${formatUnits(f.fee, token.decimals)} ${token.symbol}`,
    tx,
    analysis,
    checks: [
      { label: 'Pays exactly the Omega fee shown', ok: d.kind === 'erc20_transfer' && d.amount === f.fee, detail: `${d.amount ?? '?'} base units (${(f.bps / 100).toFixed(2)}% of the lock)` },
      { label: "Goes to Omega's fee address", ok: d.recipient === f.sink, detail: d.recipient ?? 'not decoded' },
      { label: 'Same token as the lock', ok: tx.to === lc(token.address), detail: tx.to },
      { label: 'Your balance covers the lock plus the Omega fee', ok: reads.tokenBalance >= amount + f.fee, detail: `${reads.tokenBalance} ≥ ${amount + f.fee} base units` },
    ],
    material: { ...material(chainId, account, tx, `${chainId}:${lc(token.address)}`, f.fee), recipient: f.sink },
  };
}

/**
 * The whole lock as ONE EIP-5792 wallet_sendCalls request (approve → Omega fee → lock), for wallets that report
 * atomic batches (supportsAtomicBatch). Same calls as the step-by-step plan; atomicRequired so nothing half-runs.
 */
/**
 * Whether a lock plan may be offered as one wallet confirmation: a lock with more than one step (approval and/or the
 * Omega fee), every check passing, no pre-flight problem and no failed test run. The wallet must ALSO report atomic
 * batches for the chain (supportsAtomicBatch on wallet_getCapabilities); otherwise the steps are signed one by one.
 */
export function batchEligible(plan: HoodLockPlan): boolean {
  return plan.action === 'lock' && plan.steps.length > 1 && plan.problems.length === 0 && plan.simulation.status !== 'reverted' && plan.steps.every((s) => s.checks.every((c) => c.ok));
}

export function hoodLockBatchRequest(plan: HoodLockPlan, from: `0x${string}`) {
  if (plan.action !== 'lock') throw new Error('only a lock is batched');
  const chainId = plan.steps[0]!.tx.chainId;
  return walletSendCallsRequest(chainId, from, plan.steps.map((s) => ({ to: s.tx.to, data: s.tx.data, value: s.tx.value })));
}

export function buildExtendPlan(chainId: number, account: `0x${string}`, lock: HoodLock, token: HoodLockToken, newUnlockTime: bigint, at: { block: bigint; blockTimestamp: bigint; provider: string }, simulation: HoodLockSimulation, now: number): HoodLockPlan {
  const problems = checkExtendInput(lock, account, newUnlockTime);
  const tx: BuiltTx = buildHoodLockExtendTx(chainId, lock.id, newUnlockTime);
  const dec = decodeHoodLockCall(tx.data);
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'lock' }, contractInfo: hoodLockContractInfo });
  const step: HoodLockStep = {
    id: 'extend',
    jobKind: 'hoodlock_extend',
    writeKind: 'hoodlock',
    title: `Extend lock #${lock.id}`,
    tx,
    analysis,
    checks: [
      { label: 'Calls the HoodLock locker on 4663', ok: lc(tx.to) === hoodLockAddress(chainId), detail: tx.to },
      { label: 'Lock id matches', ok: dec?.fn === 'extend' && dec.id === lock.id, detail: dec?.fn === 'extend' ? `#${dec.id}` : '?' },
      { label: 'New unlock time is later than the current one', ok: dec?.fn === 'extend' && dec.newUnlockTime === newUnlockTime && newUnlockTime > lock.unlockTime, detail: `${lock.unlockTime} → ${newUnlockTime}` },
      { label: 'You own the lock', ok: lock.owner === lc(account), detail: lock.owner },
      { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
    ],
    material: material(chainId, account, tx, `${chainId}:${lock.token}`, lock.amount),
  };
  return finish('extend', extendTerms(chainId, lock, newUnlockTime), token, [step], problems, simulation, at.block, at.blockTimestamp, at.provider, now);
}

export function buildWithdrawPlan(chainId: number, account: `0x${string}`, lock: HoodLock, token: HoodLockToken, at: { block: bigint; blockTimestamp: bigint; provider: string }, simulation: HoodLockSimulation, now: number): HoodLockPlan {
  const problems = checkWithdrawInput(lock, account, at.blockTimestamp);
  const tx: BuiltTx = buildHoodLockWithdrawTx(chainId, lock.id);
  const dec = decodeHoodLockCall(tx.data);
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'other', recipient: account }, contractInfo: hoodLockContractInfo });
  const step: HoodLockStep = {
    id: 'withdraw',
    jobKind: 'hoodlock_withdraw',
    writeKind: 'hoodlock',
    title: `Withdraw lock #${lock.id}`,
    tx,
    analysis,
    checks: [
      { label: 'Calls the HoodLock locker on 4663', ok: lc(tx.to) === hoodLockAddress(chainId), detail: tx.to },
      { label: 'Lock id matches', ok: dec?.fn === 'withdraw' && dec.id === lock.id, detail: dec?.fn === 'withdraw' ? `#${dec.id}` : '?' },
      { label: 'You own the lock (tokens go to the owner)', ok: lock.owner === lc(account), detail: lock.owner },
      { label: 'Unlock time has passed', ok: at.blockTimestamp >= lock.unlockTime, detail: `${lock.unlockTime} ≤ ${at.blockTimestamp}` },
      { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
    ],
    material: { ...material(chainId, account, tx, `${chainId}:${lock.token}`, lock.amount), recipient: lc(account) },
  };
  return finish('withdraw', withdrawTerms(chainId, lock), token, [step], problems, simulation, at.block, at.blockTimestamp, at.provider, now);
}

function finish(action: HoodLockPlan['action'], terms: HoodLockTerms, token: HoodLockToken, steps: HoodLockStep[], problems: HoodLockProblem[], simulation: HoodLockSimulation, block: bigint, blockTimestamp: bigint, provider: string, now: number): HoodLockPlan {
  const consistent = problems.length === 0 && simulation.status !== 'reverted' && steps.every((s) => s.checks.every((c) => c.ok));
  return { action, terms, token, steps, problems, simulation, block, blockTimestamp, provider, createdAt: now, expiresAt: now + HOODLOCK_REVIEW_TTL_MS, consistent, omegaFeeText: action === 'lock' ? 'None' : 'None (no Omega fee to extend or withdraw)' };
}

export function problemText(p: HoodLockProblem): string {
  return HOODLOCK_PROBLEM_TEXT[p];
}

// ---- live planners (read-only RPC) ----
/** eth_estimateGas × gas price with 20 % headroom; undefined when the call would revert or the node refuses. */
async function networkFee(rc: ReadClient, from: `0x${string}`, tx: BuiltTx): Promise<bigint | undefined> {
  try {
    const [gas, price] = await Promise.all([rc.client.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value }), rc.client.getGasPrice()]);
    return (gas * price * 12n) / 10n;
  } catch {
    return undefined;
  }
}

async function withFee(rc: ReadClient, from: `0x${string}`, p: HoodLockPlan): Promise<HoodLockPlan> {
  if (p.simulation.status !== 'ok') return p;
  const fee = await networkFee(rc, from, p.steps[p.steps.length - 1]!.tx);
  return fee === undefined ? p : { ...p, networkFeeWei: fee };
}

export async function planLock(rc: ReadClient, account: `0x${string}`, token: HoodLockToken, amount: bigint, unlockTime: bigint, now = Date.now(), opts: { omegaFeeAlreadyPaid?: boolean } = {}): Promise<HoodLockPlan> {
  const [reads, f] = await Promise.all([readLockPlanInputs(rc, account, token.address), resolveOmegaFee(rc, 'HOODLOCK_LOCK', now)]);
  const omega: HoodLockOmegaFee = { deployed: f.deployed, bps: f.bps, ...(f.charger ? { sink: f.charger } : {}), ...(opts.omegaFeeAlreadyPaid ? { alreadyPaid: true } : {}) };
  const tx = buildHoodLockLockTx(rc.chain.id, { token: token.address, amount, unlockTime, fee: reads.fee });
  const simulation: HoodLockSimulation = reads.allowance >= amount ? await simulateHoodLockTx(rc, account, tx, reads.block) : { status: 'skipped', reason: 'The lock is simulated after the approval is final (it cannot pull tokens before).' };
  return withFee(rc, account, buildLockPlan(rc.chain.id, account, token, amount, unlockTime, reads, simulation, now, omega));
}

async function lockAt(rc: ReadClient, id: bigint) {
  const block = await rc.client.getBlock({ blockTag: 'latest' });
  const lock = await createHoodLockAdapter(rc).getLock(id, block.number!);
  return { lock, at: { block: block.number!, blockTimestamp: block.timestamp, provider: rc.provider } };
}

export async function planExtend(rc: ReadClient, account: `0x${string}`, id: bigint, token: HoodLockToken, newUnlockTime: bigint, now = Date.now()): Promise<HoodLockPlan> {
  const { lock, at } = await lockAt(rc, id);
  const sim = await simulateHoodLockTx(rc, account, buildHoodLockExtendTx(rc.chain.id, id, newUnlockTime), at.block);
  return withFee(rc, account, buildExtendPlan(rc.chain.id, account, lock, token, newUnlockTime, at, sim, now));
}

export async function planWithdraw(rc: ReadClient, account: `0x${string}`, id: bigint, token: HoodLockToken, now = Date.now()): Promise<HoodLockPlan> {
  const { lock, at } = await lockAt(rc, id);
  const sim = await simulateHoodLockTx(rc, account, buildHoodLockWithdrawTx(rc.chain.id, id), at.block);
  return withFee(rc, account, buildWithdrawPlan(rc.chain.id, account, lock, token, at, sim, now));
}

/** Default unlock for a new lock: 30 days from now (well past the 10-minute minimum). */
export const DEFAULT_LOCK_DAYS = 30;

/**
 * The one rule the unlock field shows inline, and only when it is broken: at least 10 minutes from now (HoodLock
 * needs the time to still be in the future when the transaction is mined). Null when the time is fine.
 */
export function unlockRule(unlockTime: bigint | null, nowMs: number): string | null {
  if (unlockTime === null) return 'Enter a date and time.';
  return unlockTime < BigInt(Math.floor(nowMs / 1000)) + MIN_LOCK_LEAD_SECONDS ? 'Pick a time at least 10 minutes from now.' : null;
}

/** "2027-01-15T12:00" (local, from a datetime-local input) → unix seconds; null if unparsable. */
export function parseUnlockInput(v: string): bigint | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v)) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : null;
}

/** unix seconds → value for a datetime-local input (local time, minute precision). */
export function toUnlockInput(s: bigint): string {
  const d = new Date(Number(s) * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
