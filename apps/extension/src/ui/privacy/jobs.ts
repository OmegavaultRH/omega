/**
 * jobs.create payloads for privacy-pool transactions the Omega wallet sends (deposit, its token allowance, a
 * self-relayed withdrawal, an emergency exit, publishing a private address). Each goes through the normal job flow:
 * review (with these display fields) → the user's confirmation → jobs.signLocal. Nothing here signs.
 *
 * The idempotency key carries the note id, so the privacy screen finds the job of a note again after the popup closed
 * (a rejected or failed deposit then drops its pending note: nothing reached the chain).
 */
import { encodeFunctionData, getAddress, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { POOL_ABI, NATIVE, type Note, type PoolInfo } from '@omega/privacy';
import type { Job } from '@omega/domain';

const ERC20_APPROVE = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export interface PrivacyJobInput {
  kind: 'approve' | 'transfer' | 'privacy_deposit' | 'privacy_withdraw';
  idempotencyKey: string;
  material: { chainId: number; from: Address; to: Address; recipient?: Address; assetId: string; amountRaw: string; valueRaw: string; calldataHash: Hex };
  tx: { to: Address; data: Hex; value: string; chainId: number };
  summary: string;
  display: Record<string, string>;
}

const COMMON = { permissions: 'None requested', feeProvider: 'Not applicable', feeNetwork: 'Set by your wallet', slippage: 'Not applicable', minReceived: 'Not applicable' };
const rand = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
const noteKey = (prefix: string, noteId: string) => `${prefix}_${noteId.replace(/[^A-Za-z0-9_-]/g, '')}`.slice(0, 64);

/** Job key of a note's deposit / withdrawal / exit (stable, so the screen can find it again). */
export const depositKey = (noteId: string) => noteKey('pdep', noteId);
export const withdrawKey = (noteId: string, nonce = rand()) => noteKey(`pwd${nonce}`, noteId);
export const exitKey = (noteId: string, nonce = rand()) => noteKey(`pex${nonce}`, noteId);

function job(kind: PrivacyJobInput['kind'], idempotencyKey: string, from: Address, to: Address, data: Hex, value: bigint, assetId: string, amountRaw: bigint, summary: string, display: Record<string, string>, recipient?: Address): PrivacyJobInput {
  const chainId = Number(assetId.split(':')[0]);
  return {
    kind,
    idempotencyKey,
    material: { chainId, from: getAddress(from), to: getAddress(to), ...(recipient ? { recipient: getAddress(recipient) } : {}), assetId, amountRaw: amountRaw.toString(), valueRaw: value.toString(), calldataHash: keccak256(data) },
    tx: { to: getAddress(to), data, value: value.toString(), chainId },
    summary,
    display: { ...COMMON, ...display },
  };
}

const assetIdOf = (chainId: number, pool: PoolInfo) => (pool.asset === NATIVE ? `${chainId}:native` : `${chainId}:${pool.asset.toLowerCase()}`);

/** ERC-20 pools: let the pool take exactly `amount` (the deposit pulls it). */
export function approveJob(chainId: number, from: Address, pool: PoolInfo, amount: bigint, amountText: string): PrivacyJobInput {
  const data = encodeFunctionData({ abi: ERC20_APPROVE, functionName: 'approve', args: [pool.address, amount] });
  return job('approve', `pappr_${rand()}${rand()}`, from, pool.asset, data, 0n, assetIdOf(chainId, pool), amount, `Allow ${pool.label} to take ${amountText}`, {
    permissions: `${pool.label} may take ${amountText} (exactly this amount)`,
    amount: amountText,
    balanceChange: 'Network fee only',
    route: `${pool.symbol} token ${pool.asset}: approve the pool ${pool.address}. Then deposit.`,
  });
}

/** pool.deposit(asset, amount, precommitment). The note was sealed as `pending` before this job existed. */
export function depositJob(chainId: number, from: Address, pool: PoolInfo, note: Pick<Note, 'id' | 'precommitment'>, amount: bigint, amountText: string, afterFeeText: string): PrivacyJobInput {
  const native = pool.asset === NATIVE;
  const data = encodeFunctionData({ abi: POOL_ABI, functionName: 'deposit', args: [pool.asset, amount, BigInt(note.precommitment)] });
  return job('privacy_deposit', depositKey(note.id), from, pool.address, data, native ? amount : 0n, assetIdOf(chainId, pool), amount, `Deposit ${amountText} into ${pool.label}`, {
    amount: amountText,
    balanceChange: `−${amountText}; +${afterFeeText} private balance (this device)`,
    feeOmega: `${(pool.vettingFeeBps / 100).toFixed(2)}% pool deposit fee (kept by the pool, then sent to Omega’s fee collector)`,
    route: `${pool.label} ${pool.address}. Putting money in is public: your account, the pool and the amount. Which later payment uses it stays private.`,
    irreversible: 'Yes once confirmed. The money then sits in the pool; take it out privately later, or with the emergency exit (public) at any time.',
  });
}

/** The proved withdrawal, sent from the Omega wallet (self-relay; Quantum Privacy Pool notes always go this way). */
export function selfRelayJob(chainId: number, from: Address, pool: PoolInfo, noteId: string, call: { to: Address; data: Hex }, withdrawn: bigint, amountText: string, title: string, publicNote: string): PrivacyJobInput {
  return job('privacy_withdraw', withdrawKey(noteId), from, call.to, call.data, 0n, assetIdOf(chainId, pool), withdrawn, `${title} (sent from your wallet)`, {
    amount: amountText,
    balanceChange: `−${amountText} private balance`,
    route: `${pool.label} ${pool.address}: withdraw with a proof made on this device. ${publicNote}`,
    irreversible: 'Yes once confirmed.',
  });
}

/** Emergency exit (ragequit / exitRagequit): public, back to the address that may use it. */
export function exitJob(chainId: number, from: Address, pool: PoolInfo, noteId: string, call: { to: Address; data: Hex }, value: bigint, amountText: string, via: string): PrivacyJobInput {
  return job('privacy_withdraw', exitKey(noteId), from, call.to, call.data, 0n, assetIdOf(chainId, pool), value, `Emergency exit ${amountText} from ${pool.label}`, {
    amount: amountText,
    balanceChange: `−${amountText} private balance; +${amountText} wallet`,
    route: `${via}. An emergency exit is public: it shows this money was yours. It needs no approval from the pool (no ASP).`,
    irreversible: 'Yes once confirmed.',
  });
}

/** ERC-6538 registerKeys: publish the private address for this account (optional and public). */
export function registerJob(chainId: number, from: Address, tx: { to: Address; data: Hex }): PrivacyJobInput {
  return job('transfer', `preg_${rand()}${rand()}`, from, tx.to, tx.data, 0n, `${chainId}:native`, 0n, 'Publish your private address (ERC-6538 registry)', {
    amount: '0 ETH',
    balanceChange: 'Network fee only',
    route: `ERC-6538 registry ${getAddress(tx.to)}: anyone can then look up your private address from your account. Optional and public.`,
  });
}

/** Rejected by the user before signing, or failed (never sent, or reverted on chain): no deposit was made. */
const DEAD = new Set(['rejected', 'failed']);

/**
 * Pending deposit notes whose job will never put money in the pool: safe to forget. A note without a job here, or
 * with a job in any other state, is kept (it may still land, or was sent from another window).
 */
export function deadDeposits(notes: readonly Note[], jobs: readonly Pick<Job, 'idempotencyKey' | 'state'>[]): string[] {
  const byKey = new Map(jobs.map((j) => [j.idempotencyKey, j.state as string]));
  return notes.filter((n) => n.status === 'pending' && n.origin.kind === 'deposit' && DEAD.has(byKey.get(depositKey(n.id)) ?? '')).map((n) => n.id);
}
