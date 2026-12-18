/**
 * HoodLock lock / extend / withdraw for the extension (R-141). Builds the exact transaction with @omega/chain,
 * reads fee / allowance / balances / lock state and simulates with eth_call (read-only), runs the local analyzer, and
 * returns a `jobs.create` payload. The extension never signs: the job goes through review and the web-app handoff,
 * where the user's own wallet signs. Approvals are exact-amount only.
 *
 * Omega fee on a lock (HOODLOCK_LOCK): a share of the locked amount, in the locked token, as its own exact-amount
 * transfer job to Omega's fee address, created right before the lock job. Charged where that address is deployed
 * and the fee table is live (Robinhood Chain 4663); elsewhere the review says "None yet". Extending and withdrawing have no Omega fee.
 */
import { getAddress, keccak256, type Hex } from 'viem';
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
  hoodLockAddress,
  HOODLOCK_PROBLEM_TEXT,
  omegaFeeLine,
  readLockPlanInputs,
  resolveOmegaFee,
  simulateHoodLockTx,
  type HoodLockTx,
} from '@omega/chain';
import { analyzeTransaction } from '@omega/security';
import { rc } from './chain.ts';
import { fmt } from '../parts.tsx';

export const HOODLOCK_REVIEW_TTL_MS = 5 * 60_000;

export interface HlToken {
  address: `0x${string}`;
  symbol: string;
  decimals: number;
}

export interface JobCreatePayload {
  kind: 'approve' | 'transfer' | 'hoodlock_lock' | 'hoodlock_extend' | 'hoodlock_withdraw';
  idempotencyKey: string;
  material: { chainId: number; from: `0x${string}`; to: `0x${string}`; assetId: string; amountRaw: string; valueRaw: string; calldataHash: Hex; recipient?: `0x${string}` };
  tx: { to: `0x${string}`; data: Hex; value: string; chainId: number };
  quote: { quoteId: string; expiresAt: number; providerId: string };
  summary: string;
  display: Record<string, string>;
}

/** `feeJob` (Omega fee transfer) is created before `job` when present. */
export type Prepared = { ok: true; job: JobCreatePayload; feeJob?: JobCreatePayload; note?: string } | { ok: false; reason: string };

const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace('.000Z', ' UTC').replace('T', ' ');
const eth = (wei: bigint) => `${fmt(wei, 18, 6)} ETH`;

function analysisLine(from: `0x${string}`, tx: HoodLockTx, intent: Parameters<typeof analyzeTransaction>[1]['intent']): string {
  const r = analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now: Date.now(), ...(intent ? { intent } : {}), contractInfo: (a) => (a === hoodLockAddress(tx.chainId) ? { verification: 'verified', name: 'HoodLock locker' } : undefined) });
  return `${r.verdictText}: ${r.findings.map((f) => f.title).join('; ') || 'no findings'}`.slice(0, 400);
}

function job(kind: JobCreatePayload['kind'], from: `0x${string}`, tx: HoodLockTx, asset: string, amount: bigint, block: bigint, summary: string, display: Record<string, string>, recipient?: `0x${string}`): JobCreatePayload {
  const now = Date.now();
  const calldataHash = keccak256(tx.data);
  const idem = `hl_${keccak256(new TextEncoder().encode(`${kind}:${from}:${calldataHash}:${tx.value}:${block}`)).slice(2, 34)}`;
  return {
    kind,
    idempotencyKey: idem,
    material: { chainId: tx.chainId, from: getAddress(from), to: getAddress(tx.to), assetId: asset, amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash, ...(recipient ? { recipient: getAddress(recipient) } : {}) },
    tx: { to: getAddress(tx.to), data: tx.data, value: tx.value.toString(), chainId: tx.chainId },
    quote: { quoteId: `hoodlock:${block}:${calldataHash.slice(0, 18)}`, expiresAt: now + HOODLOCK_REVIEW_TTL_MS, providerId: 'hoodlock' },
    summary: summary.slice(0, 200),
    display: Object.fromEntries(Object.entries(display).map(([k, v]) => [k, v.slice(0, 400)])),
  };
}

/** Lock: an exact approval job first when the allowance is short, otherwise the simulated lock job. */
export async function prepareLock(chainId: number, owner: `0x${string}`, token: HlToken, amount: bigint, unlockTime: bigint): Promise<Prepared> {
  const c = rc(chainId);
  const locker = hoodLockAddress(chainId);
  const [r, of] = await Promise.all([readLockPlanInputs(c, owner, token.address), resolveOmegaFee(c, 'HOODLOCK_LOCK')]);
  const problems = checkLockInput({ token: token.address, amount, unlockTime, now: r.blockTimestamp, tokenBalance: r.tokenBalance, nativeBalance: r.nativeBalance, fee: r.fee });
  if (problems.length) return { ok: false, reason: problems.map((p) => HOODLOCK_PROBLEM_TEXT[p]).join(' ') };
  const omega = omegaFeeLine({ product: 'HOODLOCK_LOCK', amount, bps: of.bps, deployed: of.deployed, format: (v) => `${fmt(v, token.decimals, 8)} ${token.symbol}` });
  if (omega.charged && r.tokenBalance < amount + omega.fee) return { ok: false, reason: `Your ${token.symbol} balance does not cover the lock plus the Omega fee (${omega.text}).` };
  const asset = `${chainId}:${token.address.toLowerCase()}`;
  const terms = `Locks ${fmt(amount, token.decimals, 8)} ${token.symbol} until ${iso(unlockTime)} (unix ${unlockTime}).`;
  const irreversible = 'No one can withdraw before the unlock time: not you, not HoodLock’s admin, not Omega. The unlock time can only be extended, never shortened. This cannot be undone.';
  if (r.allowance < amount) {
    const tx = buildHoodLockApprovalTx(chainId, token.address, amount);
    return {
      ok: true,
      note: 'Step 1 of 2: give HoodLock permission to spend exactly this amount. Once that has gone through, tap Review lock again. We test the lock before you sign it.',
      job: job('approve', owner, tx, asset, amount, r.block, `Let HoodLock spend exactly ${fmt(amount, token.decimals, 8)} ${token.symbol}`, {
        amount: `Permission to spend exactly ${fmt(amount, token.decimals, 8)} ${token.symbol} (${amount} base units)`,
        permissions: `HoodLock (${locker}) may spend exactly this much ${token.symbol}, never unlimited`,
        feeProvider: 'None',
        feeOmega: `None for this step. On the lock: ${omega.text}`,
        route: `Step 1 of 2 · then: ${terms}`,
        analysis: analysisLine(owner, tx, { kind: 'approve', spender: locker, token: token.address, amount }),
      }, locker),
    };
  }
  const tx = buildHoodLockLockTx(chainId, { token: token.address, amount, unlockTime, fee: r.fee });
  const sim = await simulateHoodLockTx(c, owner, tx, r.block);
  if (sim.status === 'reverted') return { ok: false, reason: `HoodLock would reject this lock (${sim.reason}). Nothing was prepared.` };
  let feeJob: JobCreatePayload | undefined;
  if (omega.charged && of.charger) {
    const f = buildDirectFeeTransfer(chainId, of.charger, { asset: token.address, fee: omega.fee, product: 'HOODLOCK_LOCK' });
    const ftx: HoodLockTx = { chainId, to: f.to, data: f.data, value: 0n };
    feeJob = job('transfer', owner, ftx, asset, omega.fee, r.block, `Omega fee for the HoodLock lock: ${omega.text}`, {
      amount: `Omega fee ${fmt(omega.fee, token.decimals, 8)} ${token.symbol} (${omega.fee} base units)`,
      balanceChange: `−${fmt(omega.fee, token.decimals, 8)} ${token.symbol}`,
      feeProvider: 'None',
      feeOmega: omega.text,
      route: `Plain ${token.symbol} transfer of exactly this amount to Omega's fee address ${of.charger}; then the lock itself`,
      analysis: analysisLine(owner, ftx, { kind: 'transfer', token: token.address, recipient: of.charger, amount: omega.fee }),
    }, of.charger);
  }
  return {
    ok: true,
    ...(feeJob ? { feeJob, note: 'Two things to approve: the Omega fee, then the lock.' } : {}),
    job: job('hoodlock_lock', owner, tx, asset, amount, r.block, `Lock ${fmt(amount, token.decimals, 8)} ${token.symbol} on HoodLock until ${iso(unlockTime).slice(0, 16)}`, {
      amount: `Lock ${fmt(amount, token.decimals, 8)} ${token.symbol} (${amount} base units)`,
      balanceChange: `${fmt(amount, token.decimals, 8)} ${token.symbol} into the locker, plus ${eth(r.fee)} HoodLock fee`,
      feeProvider: `${eth(r.fee)} HoodLock fee (${r.fee} wei, read from fee() at block ${r.block}; not refunded)`,
      feeOmega: feeJob ? `${omega.text}, paid in the separate fee step` : omega.text,
      unlock: `${iso(unlockTime)} · unix ${unlockTime}`,
      irreversible,
      terms: `${terms} The lock records the amount the locker actually receives (a fee-on-transfer token records less). After unlock only the lock owner can withdraw, in one piece.`,
      simulation: sim.status === 'ok' ? `Test run worked at block ${sim.block}${sim.returnedId !== undefined ? ` · new lock #${sim.returnedId}` : ''} (eth_call)` : sim.reason,
      analysis: analysisLine(owner, tx, { kind: 'lock', token: token.address, amount }),
    }),
  };
}

async function lockAt(chainId: number, id: bigint) {
  const c = rc(chainId);
  const b = await c.client.getBlock({ blockTag: 'latest' });
  return { c, block: b.number!, ts: b.timestamp, lock: await createHoodLockAdapter(c).getLock(id, b.number!) };
}

export async function prepareExtend(chainId: number, owner: `0x${string}`, id: bigint, token: HlToken, newUnlockTime: bigint): Promise<Prepared> {
  const { c, block, lock } = await lockAt(chainId, id);
  const problems = checkExtendInput(lock, owner, newUnlockTime);
  if (problems.length) return { ok: false, reason: problems.map((p) => HOODLOCK_PROBLEM_TEXT[p]).join(' ') };
  const tx = buildHoodLockExtendTx(chainId, id, newUnlockTime);
  const sim = await simulateHoodLockTx(c, owner, tx, block);
  if (sim.status === 'reverted') return { ok: false, reason: `HoodLock would reject this (${sim.reason}).` };
  return {
    ok: true,
    job: job('hoodlock_extend', owner, tx, `${chainId}:${lock.token}`, lock.amount, block, `Extend HoodLock lock #${id} to ${iso(newUnlockTime).slice(0, 16)}`, {
      amount: `Lock #${id}: ${fmt(lock.amount, token.decimals, 8)} ${token.symbol} stays locked longer`,
      unlock: `${iso(lock.unlockTime)} → ${iso(newUnlockTime)} · unix ${newUnlockTime}`,
      irreversible: 'A lock can never be shortened again. This cannot be undone.',
      feeProvider: 'None (HoodLock charges no fee to extend)',
      feeOmega: 'None (no Omega fee to extend)',
      simulation: `Test run worked at block ${block} (eth_call)`,
      analysis: analysisLine(owner, tx, { kind: 'lock' }),
    }),
  };
}

export async function prepareWithdraw(chainId: number, owner: `0x${string}`, id: bigint, token: HlToken): Promise<Prepared> {
  const { c, block, ts, lock } = await lockAt(chainId, id);
  const problems = checkWithdrawInput(lock, owner, ts);
  if (problems.length) return { ok: false, reason: problems.map((p) => HOODLOCK_PROBLEM_TEXT[p]).join(' ') };
  const tx = buildHoodLockWithdrawTx(chainId, id);
  const sim = await simulateHoodLockTx(c, owner, tx, block);
  if (sim.status === 'reverted') return { ok: false, reason: `HoodLock would reject this (${sim.reason}).` };
  return {
    ok: true,
    job: job('hoodlock_withdraw', owner, tx, `${chainId}:${lock.token}`, lock.amount, block, `Withdraw HoodLock lock #${id}`, {
      amount: `${fmt(lock.amount, token.decimals, 8)} ${token.symbol} back to the lock owner`,
      irreversible: 'The lock closes for good after withdrawal.',
      feeProvider: 'None (HoodLock charges no fee to withdraw)',
      feeOmega: 'None (no Omega fee to withdraw)',
      simulation: `Test run worked at block ${block} (eth_call)`,
      analysis: analysisLine(owner, tx, { kind: 'other', recipient: owner }),
    }, owner),
  };
}
