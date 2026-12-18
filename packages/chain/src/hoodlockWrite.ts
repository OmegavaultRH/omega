/**
 * HoodLock (RobinhoodLocker) write builders: lock, extend, withdraw. Omega only BUILDS calldata and reads chain
 * state to check it; the user's own wallet signs and sends. Nothing here signs, sends or holds a key.
 *
 * Semantics, from reference/RobinhoodLocker.sol (the runtime bytecode at the 4663 deployment equals that source
 * compiled with solc 0.8.35, apart from the trailing metadata hash; see hoodlockWrite.test.ts / R-141):
 *  - `lock(token, amount, unlockTime)` payable. Requires msg.value >= fee (the flat ETH fee, paid to the fee
 *    collector; any excess is refunded), amount > 0, token != 0, unlockTime > block.timestamp, and a prior ERC-20
 *    approval of `amount` to the locker. The lock records the amount actually RECEIVED (fee-on-transfer tokens
 *    record less). Returns the new id (`nextLockId++`). The caller becomes the lock owner.
 *  - `extend(id, newUnlockTime)`: owner only, not withdrawn, newUnlockTime must be strictly later. No fee. It can
 *    never shorten a lock.
 *  - `withdraw(id)`: owner only, not withdrawn, block.timestamp >= unlockTime. Sends the full recorded amount to
 *    the owner. No fee. There is no partial withdrawal and no early exit for anyone, admin included.
 *  - The admin can change only the fee, fee collector and admin key; it cannot move locked tokens.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, formatEther, getAddress, type Hex } from 'viem';
import { HOODLOCK_ABI } from './abi/hoodlock.ts';
import { HOODLOCK_DEPLOYMENTS, type HoodLock } from './hoodlock.ts';
import { buildExactApprovalTx } from './uniswap.ts';
import type { ReadClient } from './read.ts';

export const HOODLOCK_WRITE_VERSION = '1.0.0' as const;

/** Unlock must be at least this far after the latest block when reviewed, so it is still in the future when mined. */
export const MIN_LOCK_LEAD_SECONDS = 600n;
/** Above this the review warns that the lock is effectively permanent. */
export const LONG_LOCK_SECONDS = 10n * 365n * 86_400n;
/** Unix seconds above this are almost certainly milliseconds by mistake (year ~2286). */
export const MAX_SANE_UNIX_SECONDS = 10_000_000_000n;

export interface HoodLockTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
}

export type HoodLockAction = 'lock' | 'extend' | 'withdraw';

export function hoodLockAddress(chainId: number): `0x${string}` {
  const d = HOODLOCK_DEPLOYMENTS[chainId];
  if (!d) throw new Error(`no HoodLock deployment known for chain ${chainId}`);
  return d.address.toLowerCase() as `0x${string}`;
}

/** `lock` with msg.value = exactly the fee read from the contract (never more; the contract would refund excess). */
export function buildHoodLockLockTx(chainId: number, p: { token: `0x${string}`; amount: bigint; unlockTime: bigint; fee: bigint }): HoodLockTx {
  if (p.amount <= 0n) throw new Error('amount must be positive');
  if (p.fee < 0n) throw new Error('fee must not be negative');
  if (/^0x0{40}$/i.test(p.token)) throw new Error('token must not be the zero address');
  return { chainId, to: hoodLockAddress(chainId), data: encodeFunctionData({ abi: HOODLOCK_ABI, functionName: 'lock', args: [getAddress(p.token), p.amount, p.unlockTime] }), value: p.fee };
}

export function buildHoodLockExtendTx(chainId: number, id: bigint, newUnlockTime: bigint): HoodLockTx {
  return { chainId, to: hoodLockAddress(chainId), data: encodeFunctionData({ abi: HOODLOCK_ABI, functionName: 'extend', args: [id, newUnlockTime] }), value: 0n };
}

export function buildHoodLockWithdrawTx(chainId: number, id: bigint): HoodLockTx {
  return { chainId, to: hoodLockAddress(chainId), data: encodeFunctionData({ abi: HOODLOCK_ABI, functionName: 'withdraw', args: [id] }), value: 0n };
}

/** Exact-amount approval of `amount` to the HoodLock locker (never unlimited). */
export function buildHoodLockApprovalTx(chainId: number, token: `0x${string}`, amount: bigint): HoodLockTx {
  if (amount <= 0n) throw new Error('approval amount must be positive');
  const a = buildExactApprovalTx(token.toLowerCase() as `0x${string}`, hoodLockAddress(chainId), amount);
  return { chainId, to: a.to, data: a.data, value: 0n };
}

export type DecodedHoodLockCall =
  | { fn: 'lock'; token: `0x${string}`; amount: bigint; unlockTime: bigint }
  | { fn: 'extend'; id: bigint; newUnlockTime: bigint }
  | { fn: 'withdraw'; id: bigint }
  | { fn: 'transferLockOwnership'; id: bigint; newOwner: `0x${string}` };

/** Independent decode of HoodLock calldata with the contract's own ABI. Null for anything else. */
export function decodeHoodLockCall(data: Hex): DecodedHoodLockCall | null {
  try {
    const d = decodeFunctionData({ abi: HOODLOCK_ABI, data });
    const a = (d.args ?? []) as readonly unknown[];
    switch (d.functionName) {
      case 'lock':
        return { fn: 'lock', token: String(a[0]).toLowerCase() as `0x${string}`, amount: a[1] as bigint, unlockTime: a[2] as bigint };
      case 'extend':
        return { fn: 'extend', id: a[0] as bigint, newUnlockTime: a[1] as bigint };
      case 'withdraw':
        return { fn: 'withdraw', id: a[0] as bigint };
      case 'transferLockOwnership':
        return { fn: 'transferLockOwnership', id: a[0] as bigint, newOwner: String(a[1]).toLowerCase() as `0x${string}` };
    }
  } catch {
    /* not HoodLock calldata */
  }
  return null;
}

// ---- pre-flight checks (pure) ----
export type HoodLockProblem =
  | 'amount_zero'
  | 'unlock_in_past'
  | 'unlock_too_soon'
  | 'unlock_looks_like_ms'
  | 'insufficient_token_balance'
  | 'insufficient_eth_for_fee'
  | 'not_owner'
  | 'already_withdrawn'
  | 'not_later'
  | 'still_locked'
  | 'token_zero';

export const HOODLOCK_PROBLEM_TEXT: Readonly<Record<HoodLockProblem, string>> = {
  amount_zero: 'Enter an amount greater than zero.',
  unlock_in_past: 'The unlock time is in the past. HoodLock rejects it.',
  unlock_too_soon: 'Choose an unlock time at least 10 minutes from now, so it is still in the future when the transaction is mined.',
  unlock_looks_like_ms: 'The unlock time is far beyond year 2286; it looks like milliseconds instead of seconds.',
  insufficient_token_balance: 'This wallet does not hold enough of the token.',
  insufficient_eth_for_fee: 'This wallet does not hold enough ETH for the HoodLock fee.',
  not_owner: 'Only the current lock owner can do this, and this wallet is not the owner.',
  already_withdrawn: 'This lock was already withdrawn.',
  not_later: 'The new unlock time must be later than the current one. HoodLock can never shorten a lock.',
  still_locked: 'This lock has not reached its unlock time yet. No one can withdraw it early.',
  token_zero: 'The token address is the zero address.',
};

export function checkLockInput(p: { token: `0x${string}`; amount: bigint; unlockTime: bigint; now: bigint; tokenBalance?: bigint; nativeBalance?: bigint; fee?: bigint }): HoodLockProblem[] {
  const out: HoodLockProblem[] = [];
  if (/^0x0{40}$/i.test(p.token)) out.push('token_zero');
  if (p.amount <= 0n) out.push('amount_zero');
  if (p.unlockTime >= MAX_SANE_UNIX_SECONDS) out.push('unlock_looks_like_ms');
  else if (p.unlockTime <= p.now) out.push('unlock_in_past');
  else if (p.unlockTime < p.now + MIN_LOCK_LEAD_SECONDS) out.push('unlock_too_soon');
  if (p.tokenBalance !== undefined && p.tokenBalance < p.amount) out.push('insufficient_token_balance');
  if (p.nativeBalance !== undefined && p.fee !== undefined && p.nativeBalance < p.fee) out.push('insufficient_eth_for_fee');
  return out;
}

export function checkExtendInput(lock: HoodLock, account: `0x${string}`, newUnlockTime: bigint): HoodLockProblem[] {
  const out: HoodLockProblem[] = [];
  if (lock.owner.toLowerCase() !== account.toLowerCase()) out.push('not_owner');
  if (lock.withdrawn) out.push('already_withdrawn');
  if (newUnlockTime >= MAX_SANE_UNIX_SECONDS) out.push('unlock_looks_like_ms');
  else if (newUnlockTime <= lock.unlockTime) out.push('not_later');
  return out;
}

export function checkWithdrawInput(lock: HoodLock, account: `0x${string}`, now: bigint): HoodLockProblem[] {
  const out: HoodLockProblem[] = [];
  if (lock.owner.toLowerCase() !== account.toLowerCase()) out.push('not_owner');
  if (lock.withdrawn) out.push('already_withdrawn');
  if (now < lock.unlockTime) out.push('still_locked');
  return out;
}

// ---- terms shown before the wallet opens ----
export interface HoodLockTerms {
  action: HoodLockAction;
  locker: `0x${string}`;
  token?: `0x${string}`;
  amount?: bigint;
  lockId?: bigint;
  unlockTime: bigint;
  previousUnlockTime?: bigint;
  feeWei: bigint;
  /** Plain statements, each shown verbatim in the review. */
  statements: string[];
  warnings: string[];
}

const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace('.000Z', 'Z');

export function lockTerms(chainId: number, p: { token: `0x${string}`; amount: bigint; unlockTime: bigint; fee: bigint; now: bigint }): HoodLockTerms {
  const warnings: string[] = [];
  if (p.unlockTime - p.now > LONG_LOCK_SECONDS) warnings.push('This lock lasts more than 10 years. Treat the tokens as permanently unavailable until then.');
  return {
    action: 'lock',
    locker: hoodLockAddress(chainId),
    token: p.token.toLowerCase() as `0x${string}`,
    amount: p.amount,
    unlockTime: p.unlockTime,
    feeWei: p.fee,
    statements: [
      `Tokens move from your wallet into the HoodLock locker and stay there until ${iso(p.unlockTime)} (unix ${p.unlockTime}).`,
      'No one can withdraw them before that time: not you, not HoodLock’s admin, not Omega. This cannot be undone.',
      'The unlock time can later be extended, never shortened.',
      `HoodLock charges a flat fee of ${formatEther(p.fee)} ETH (${p.fee} wei), paid to its fee collector and not refunded.`,
      'The lock records the amount the locker actually receives. A token that takes a fee on transfer records less.',
      'After unlock, only the lock owner (you, unless you transfer the lock) can withdraw, in one piece.',
    ],
    warnings,
  };
}

export function extendTerms(chainId: number, lock: HoodLock, newUnlockTime: bigint): HoodLockTerms {
  return {
    action: 'extend',
    locker: hoodLockAddress(chainId),
    token: lock.token,
    amount: lock.amount,
    lockId: lock.id,
    unlockTime: newUnlockTime,
    previousUnlockTime: lock.unlockTime,
    feeWei: 0n,
    statements: [
      `Lock #${lock.id} moves from ${iso(lock.unlockTime)} to ${iso(newUnlockTime)} (unix ${newUnlockTime}).`,
      'This is irreversible: HoodLock can never shorten a lock again.',
      'HoodLock charges no fee to extend. Only the network fee applies.',
    ],
    warnings: newUnlockTime - lock.unlockTime > LONG_LOCK_SECONDS ? ['This adds more than 10 years.'] : [],
  };
}

export function withdrawTerms(chainId: number, lock: HoodLock): HoodLockTerms {
  return {
    action: 'withdraw',
    locker: hoodLockAddress(chainId),
    token: lock.token,
    amount: lock.amount,
    lockId: lock.id,
    unlockTime: lock.unlockTime,
    feeWei: 0n,
    statements: [
      `The full recorded amount of lock #${lock.id} goes back to the lock owner (${lock.owner}).`,
      'The lock is then closed for good; it cannot be re-locked or extended.',
      'HoodLock charges no fee to withdraw. Only the network fee applies.',
    ],
    warnings: [],
  };
}

// ---- reads that prepare a plan ----
export interface LockPlanReads {
  block: bigint;
  blockTimestamp: bigint;
  fee: bigint;
  allowance: bigint;
  tokenBalance: bigint;
  nativeBalance: bigint;
  provider: string;
}

/** Read fee, allowance and balances for a lock, pinned to one block. Read-only. */
export async function readLockPlanInputs(rc: ReadClient, owner: `0x${string}`, token: `0x${string}`): Promise<LockPlanReads> {
  const locker = hoodLockAddress(rc.chain.id);
  const block = await rc.client.getBlock({ blockTag: 'latest' });
  const blockNumber = block.number!;
  const [fee, allowance, tokenBalance, nativeBalance] = await Promise.all([
    rc.client.readContract({ address: locker, abi: HOODLOCK_ABI, functionName: 'fee', blockNumber }),
    rc.client.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'allowance', args: [getAddress(owner), getAddress(locker)], blockNumber }),
    rc.client.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'balanceOf', args: [getAddress(owner)], blockNumber }),
    rc.client.getBalance({ address: getAddress(owner), blockNumber }),
  ]);
  return { block: blockNumber, blockTimestamp: block.timestamp, fee, allowance, tokenBalance, nativeBalance, provider: rc.provider };
}

export type HoodLockSimulation =
  | { status: 'ok'; block: bigint; returnedId?: bigint }
  | { status: 'reverted'; block: bigint; reason: string }
  | { status: 'skipped'; reason: string };

/**
 * eth_call the exact transaction from the user's address against current state. Read-only; nothing is sent.
 * For `lock` this only succeeds once the allowance is in place, so it is skipped while an approval is pending.
 */
export async function simulateHoodLockTx(rc: ReadClient, from: `0x${string}`, tx: HoodLockTx, blockNumber?: bigint): Promise<HoodLockSimulation> {
  // cacheTime 0: viem caches the block number for a polling interval, which would simulate against an older block.
  const block = blockNumber ?? (await rc.client.getBlockNumber({ cacheTime: 0 }));
  try {
    const r = await rc.client.call({ account: getAddress(from), to: getAddress(tx.to), data: tx.data, value: tx.value, blockNumber: block });
    const out = r.data && r.data.length >= 66 ? BigInt(r.data.slice(0, 66)) : undefined;
    return { status: 'ok', block, ...(decodeHoodLockCall(tx.data)?.fn === 'lock' && out !== undefined ? { returnedId: out } : {}) };
  } catch (e) {
    const msg = (e as { shortMessage?: string; details?: string; message?: string });
    const text = [msg.details, msg.shortMessage, msg.message].find((s) => typeof s === 'string' && s.length) ?? 'reverted';
    const known = ['fee too low', 'amount = 0', 'token = 0', 'unlock in the past', 'transferFrom failed', 'nothing received', 'not lock owner', 'already withdrawn', 'still locked', 'must be later', 'transfer failed'].find((k) => text.includes(k));
    return { status: 'reverted', block, reason: known ?? text.slice(0, 200) };
  }
}
