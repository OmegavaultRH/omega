/**
 * HoodLock lock / extend / withdraw plans for the mobile review. Same builders the web app and extension use
 * (@omega/chain hoodlockWrite): calldata built locally, decoded again independently and compared with the terms the
 * user sees, approvals exact-amount only. Nothing here signs or sends; the user's own wallet signs (hand-off).
 */
import { keccak256 } from 'viem';
import {
  buildHoodLockApprovalTx,
  buildHoodLockExtendTx,
  buildHoodLockLockTx,
  buildHoodLockWithdrawTx,
  checkExtendInput,
  checkLockInput,
  checkWithdrawInput,
  decodeHoodLockCall,
  extendTerms,
  HOODLOCK_PROBLEM_TEXT,
  lockTerms,
  withdrawTerms,
  type HoodLock,
  type HoodLockAction,
  type HoodLockProblem,
  type HoodLockTerms,
  type HoodLockTx,
} from '@omega/chain';
import type { JobKind, Material } from '@omega/domain';

export interface HoodLockStep {
  id: 'approve' | HoodLockAction;
  title: string;
  tx: HoodLockTx;
}

export interface HoodLockPlan {
  action: HoodLockAction;
  terms: HoodLockTerms;
  problems: { code: HoodLockProblem; text: string }[];
  steps: HoodLockStep[];
  /** Independent decode of the main call matches the terms shown. */
  decodedMatches: boolean;
  /** Fields for the Activity job (non-sensitive). */
  material: Material;
  jobKind: JobKind;
}

const CHAIN = 4663;
const problems = (ps: HoodLockProblem[]) => ps.map((code) => ({ code, text: HOODLOCK_PROBLEM_TEXT[code] }));
const lc = (a: string) => a.toLowerCase() as `0x${string}`;

/** Parses "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" as UTC into unix seconds. Null for anything else. */
export function parseUnlockDate(input: string): bigint | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(input.trim());
  if (!m) return null;
  const [y, mo, d, h = '00', mi = '00'] = m.slice(1) as [string, string, string, string?, string?];
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  const back = new Date(ms);
  if (Number.isNaN(ms) || back.getUTCFullYear() !== Number(y) || back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d) || Number(h) > 23 || Number(mi) > 59) return null;
  return BigInt(Math.floor(ms / 1000));
}

export const isoUtc = (s: bigint) => new Date(Number(s) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function planLock(p: { account: `0x${string}`; token: `0x${string}`; amount: bigint; unlockTime: bigint; now: bigint; fee: bigint; allowance: bigint; tokenBalance?: bigint; nativeBalance?: bigint }): HoodLockPlan {
  const ps = checkLockInput({ token: p.token, amount: p.amount, unlockTime: p.unlockTime, now: p.now, fee: p.fee, ...(p.tokenBalance !== undefined ? { tokenBalance: p.tokenBalance } : {}), ...(p.nativeBalance !== undefined ? { nativeBalance: p.nativeBalance } : {}) });
  const terms = lockTerms(CHAIN, { token: p.token, amount: p.amount, unlockTime: p.unlockTime, fee: p.fee, now: p.now });
  const steps: HoodLockStep[] = [];
  let decodedMatches = false;
  if (!ps.includes('amount_zero') && !ps.includes('token_zero')) {
    if (p.allowance < p.amount) steps.push({ id: 'approve', title: 'Give HoodLock permission to spend exactly this amount', tx: buildHoodLockApprovalTx(CHAIN, p.token, p.amount) });
    const tx = buildHoodLockLockTx(CHAIN, { token: p.token, amount: p.amount, unlockTime: p.unlockTime, fee: p.fee });
    steps.push({ id: 'lock', title: 'Lock in HoodLock', tx });
    const d = decodeHoodLockCall(tx.data);
    decodedMatches = !!d && d.fn === 'lock' && d.token === lc(p.token) && d.amount === p.amount && d.unlockTime === p.unlockTime && tx.value === p.fee;
  }
  const main = steps[steps.length - 1]?.tx;
  return { action: 'lock', terms, problems: problems(ps), steps, decodedMatches, jobKind: 'hoodlock_lock', material: material(p.account, main, `${CHAIN}:${lc(p.token)}`, p.amount) };
}

export function planExtend(lock: HoodLock, account: `0x${string}`, newUnlockTime: bigint): HoodLockPlan {
  const ps = checkExtendInput(lock, account, newUnlockTime);
  const tx = buildHoodLockExtendTx(CHAIN, lock.id, newUnlockTime);
  const d = decodeHoodLockCall(tx.data);
  return { action: 'extend', terms: extendTerms(CHAIN, lock, newUnlockTime), problems: problems(ps), steps: [{ id: 'extend', title: `Extend lock #${lock.id}`, tx }], decodedMatches: !!d && d.fn === 'extend' && d.id === lock.id && d.newUnlockTime === newUnlockTime && tx.value === 0n, jobKind: 'hoodlock_extend', material: material(account, tx, `${CHAIN}:${lc(lock.token)}`, lock.amount) };
}

export function planWithdraw(lock: HoodLock, account: `0x${string}`, now: bigint): HoodLockPlan {
  const ps = checkWithdrawInput(lock, account, now);
  const tx = buildHoodLockWithdrawTx(CHAIN, lock.id);
  const d = decodeHoodLockCall(tx.data);
  return { action: 'withdraw', terms: withdrawTerms(CHAIN, lock), problems: problems(ps), steps: [{ id: 'withdraw', title: `Take out lock #${lock.id}`, tx }], decodedMatches: !!d && d.fn === 'withdraw' && d.id === lock.id && tx.value === 0n, jobKind: 'hoodlock_withdraw', material: material(account, tx, `${CHAIN}:${lc(lock.token)}`, lock.amount) };
}

function material(from: `0x${string}`, tx: HoodLockTx | undefined, assetId: string, amount: bigint): Material {
  return { chainId: CHAIN, from: lc(from), to: lc(tx?.to ?? '0x0000000000000000000000000000000000000000'), assetId, amountRaw: amount.toString(), valueRaw: (tx?.value ?? 0n).toString(), ...(tx ? { calldataHash: keccak256(tx.data) } : {}) };
}

/** A plan can be handed to a wallet only when nothing is wrong and the independent decode agrees with the terms. */
export const planReady = (p: HoodLockPlan) => p.problems.length === 0 && p.decodedMatches && p.steps.length > 0;
