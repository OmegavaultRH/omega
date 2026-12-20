/**
 * The steps of a private action on the phone around the shared pipeline (@omega/privacy): what the screens call, in the
 * same order, and what the fork test (test/privacyPhone.fork.test.ts) runs. The note's secrets are sealed into the notes
 * file BEFORE the wallet sees any transaction, so a crash or a closed app never loses money that went into a pool.
 */
import { getAddress, type Address, type Hex } from 'viem';
import type { ReadClient } from '@omega/chain';
import {
  authKeyHashOfSeed,
  buildRagequit,
  exitPathOf,
  findDeposit,
  NATIVE,
  newPqSeed,
  newSecrets,
  noteId,
  quantumPrecommitment,
  secretsRecord,
  type Note,
  type PoolInfo,
  type ShieldedNetwork,
  type VaultContents,
} from '@omega/privacy';
import { afterDepositFee, depositIntent, exitIntent, poolAmount, type PrivacyIntent } from './intents';

export type Save = (f: (c: VaultContents) => VaultContents) => Promise<unknown>;

const ERC20_ALLOWANCE = [{ type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'o', type: 'address' }, { name: 's', type: 'address' }], outputs: [{ type: 'uint256' }] }] as const;

/** Allowance the pool still needs for an ERC-20 deposit (0n for ETH or when it is already enough). */
export async function allowanceNeeded(rc: ReadClient, pool: PoolInfo, owner: Address, amount: bigint): Promise<bigint> {
  if (pool.asset === NATIVE) return 0n;
  const a = await rc.client.readContract({ address: pool.asset, abi: ERC20_ALLOWANCE, functionName: 'allowance', args: [owner, pool.address] });
  return a >= amount ? 0n : amount;
}

/** Why `amount` cannot go into `pool` (null when it can). */
export function depositProblem(pool: PoolInfo, amount: bigint | null): string | null {
  if (!amount || amount <= 0n) return 'Enter an amount.';
  if (amount < pool.minDeposit) return `The pool's smallest deposit is ${poolAmount(pool.minDeposit, pool)}.`;
  return null;
}

/**
 * New note secrets for a deposit, sealed as `pending` in the notes file, then the deposit transaction for review.
 * Quantum Privacy Pools get a one-time post-quantum key per note, committed in its precommitment.
 */
export async function startDeposit(net: ShieldedNetwork, pool: PoolInfo, account: Address, amount: bigint, save: Save, now = Date.now()): Promise<{ noteId: string; tx: PrivacyIntent }> {
  const problem = depositProblem(pool, amount);
  if (problem) throw new Error(problem);
  const base = newSecrets();
  const pqSeed = pool.kind === 'quantum' ? newPqSeed() : null;
  const sec = pqSeed ? { ...base, precommitment: quantumPrecommitment(base.nullifier, base.secret, authKeyHashOfSeed(pqSeed)) } : base;
  const id = noteId();
  const value = afterDepositFee(amount, pool);
  const note: Note = { id, chainId: net.chainId, pool: pool.address, asset: pool.asset, value: value.toString(), ...secretsRecord(sec), ...(pqSeed ? { pq: { seed: pqSeed } } : {}), status: 'pending', origin: { kind: 'deposit' }, depositor: getAddress(account), createdAt: now };
  await save((c) => ({ ...c, notes: [...c.notes, note] }));
  return { noteId: id, tx: depositIntent(net.chainId, account, pool, note, amount) };
}

/** Nothing reached the chain (closed before signing, refused or failed before sending): forget the pending note. */
export async function dropPendingDeposit(id: string, save: Save): Promise<void> {
  await save((c) => ({ ...c, notes: c.notes.filter((n) => !(n.id === id && n.status === 'pending' && n.origin.kind === 'deposit')) }));
}

/**
 * After the deposit transaction: read its receipt and record the note's leaf (label, commitment, index, value after
 * the fee). A reverted deposit drops the pending note (nothing went in). Returns the note's new status.
 */
export async function settleDeposit(rc: ReadClient, id: string, txHash: Hex, current: () => VaultContents | null, save: Save): Promise<'unspent' | 'dropped' | 'pending'> {
  const receipt = await rc.client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  if (receipt.status !== 'success') {
    await dropPendingDeposit(id, save);
    return 'dropped';
  }
  const n = current()?.notes.find((x) => x.id === id);
  if (!n) return 'pending';
  const d = findDeposit(receipt, n.pool as Address, BigInt(n.precommitment));
  if (!d) return 'pending';
  await save((c) => ({ ...c, notes: c.notes.map((x) => (x.id === id ? { ...x, status: 'unspent' as const, value: d.value.toString(), label: d.label.toString(), commitment: d.commitment.toString(), leafIndex: d.leafIndex, origin: { ...x.origin, txHash } } : x)) }));
  return 'unspent';
}

/**
 * The emergency exit of a note, as a transaction for this wallet: the ragequit proof is made on this phone, then the
 * call is checked against the note (shared buildRagequit). `account` must be the address the exit belongs to.
 */
export async function prepareExit(rc: ReadClient, net: ShieldedNetwork, note: Note, all: readonly Note[], account: Address, pool: PoolInfo): Promise<PrivacyIntent> {
  const path = exitPathOf(note, all);
  if (path.kind !== 'ragequit' && path.kind !== 'exit_ragequit') throw new Error(path.text);
  const owner = getAddress(path.kind === 'ragequit' ? path.by : path.owner);
  if (owner !== getAddress(account)) throw new Error(`Only ${owner} can use this emergency exit. Select that account in Wallet.`);
  let salt: Hex | undefined;
  if (path.kind === 'exit_ragequit') {
    salt = (note.exit ?? all.find((x) => x.id === note.origin.parent)?.exit)?.salt as Hex | undefined;
    if (!salt) throw new Error('The exit secret of this note is missing on this phone.');
  }
  const call = await buildRagequit(rc, net, note, path.kind === 'exit_ragequit' ? { kind: 'exit_ragequit', adapter: getAddress(path.adapter), salt: salt! } : { kind: 'ragequit', depositor: owner });
  return exitIntent(net.chainId, account, pool, call, BigInt(note.value));
}

/** After a confirmed emergency exit: the note is closed (public exit). */
export async function markExited(id: string, txHash: Hex, save: Save): Promise<void> {
  await save((c) => ({ ...c, notes: c.notes.map((n) => (n.id === id ? { ...n, status: 'exited' as const, spentBy: { txHash, action: 'ragequit' as const } } : n)) }));
}

export interface PoolBalance {
  pool: PoolInfo;
  /** Ready to use (deposit landed). */
  unspent: bigint;
  /** Sent, waiting for the deposit or the change of a withdrawal to land. */
  pending: bigint;
  notes: number;
}

/** Private balance per pool on this network, from the notes on this phone. */
export function privateBalances(net: ShieldedNetwork, c: VaultContents): PoolBalance[] {
  return net.pools
    .map((pool) => {
      const mine = c.notes.filter((n) => n.chainId === net.chainId && n.pool.toLowerCase() === pool.address.toLowerCase());
      const sum = (s: Note['status']) => mine.filter((n) => n.status === s).reduce((a, n) => a + BigInt(n.value), 0n);
      return { pool, unspent: sum('unspent'), pending: sum('pending'), notes: mine.filter((n) => n.status === 'unspent' || n.status === 'pending').length };
    })
    .filter((b) => b.notes > 0);
}
