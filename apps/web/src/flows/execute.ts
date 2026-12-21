/**
 * Review → authorize → submit, shared by every flow. Nothing here runs without an explicit user action in the
 * UI, and nothing is retried automatically. The wallet shows its own confirmation; Omega only constructs the
 * request (eth_sendTransaction with from/to/data/value) after the job passed review with a matching digest.
 */
import { materialDigest, type JobKind, type Material, type TxEvent } from '@omega/domain';
import { WalletSessionError, txErrorText, type SessionBinding } from '@omega/chain';
import { keccak256, type Hex } from 'viem';
import type { JobMeta, JobStore, StoredJob } from '../jobs/jobStore.ts';
import type { BuiltTx } from './swap.ts';

export interface ReviewSeed {
  kind: JobKind;
  material: Material;
  meta: JobMeta;
  /** Quote reference (swaps); omit for transactions validated by simulation/building only. */
  quote?: { quoteId: string; expiresAt: number; providerId?: string };
  /** Block the transaction was simulated/built against. */
  simulatedAtBlock?: bigint;
}

/** Create a job and walk it to `review`. Throws if the reducer refuses (e.g. quote already expired). */
export function openReview(jobs: JobStore, seed: ReviewSeed, now = Date.now()): StoredJob {
  const rec = jobs.create({ kind: seed.kind, material: seed.material, meta: seed.meta, now });
  const id = rec.job.id;
  const steps: TxEvent[] = [{ type: 'START_VALIDATION' }];
  if (seed.quote) steps.push({ type: 'QUOTE_RECEIVED', ...seed.quote });
  if (seed.simulatedAtBlock !== undefined || !seed.quote) steps.push({ type: 'SIMULATED', block: seed.simulatedAtBlock ?? 0n });
  steps.push({ type: 'OPEN_REVIEW' });
  for (const ev of steps) {
    const r = jobs.dispatch(id, ev, now);
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  }
  return jobs.get(id)!;
}

/**
 * A fresh quote for a job that is still in review (the user has not pressed Authorize): the same job takes the new
 * material and quote and is back in review (MATERIAL_CHANGED → QUOTE_RECEIVED → SIMULATED → OPEN_REVIEW). Refused
 * (returns false, nothing changed) once the wallet was asked, so a request in the wallet is never swapped underneath.
 */
export function refreshReview(jobs: JobStore, jobId: string, seed: Pick<ReviewSeed, 'material' | 'quote' | 'simulatedAtBlock'>, now = Date.now()): boolean {
  const cur = jobs.get(jobId);
  if (!cur || cur.job.state !== 'review' || !seed.quote) return false;
  const steps: TxEvent[] = [
    { type: 'MATERIAL_CHANGED', material: seed.material },
    { type: 'QUOTE_RECEIVED', ...seed.quote },
    { type: 'SIMULATED', block: seed.simulatedAtBlock ?? 0n },
    { type: 'OPEN_REVIEW' },
  ];
  for (const ev of steps) {
    const r = jobs.dispatch(jobId, ev, now);
    if (!r.ok) return false;
  }
  return jobs.get(jobId)?.job.state === 'review';
}

/**
 * True only when the transaction about to be sent is exactly the reviewed one: same chain, same target, the same
 * calldata (keccak256) and the same native value. Material without a calldata hash or value is refused (fail closed).
 */
export function txMatchesMaterial(tx: BuiltTx, m: Material): boolean {
  if (tx.chainId !== m.chainId || tx.to.toLowerCase() !== m.to.toLowerCase()) return false;
  if (!m.calldataHash || m.valueRaw === undefined) return false;
  if (keccak256(tx.data ?? '0x').toLowerCase() !== m.calldataHash.toLowerCase()) return false;
  return tx.value.toString() === m.valueRaw;
}

export interface WalletPort {
  binding(): SessionBinding;
  send(b: SessionBinding, tx: { to: `0x${string}`; data?: Hex; value?: bigint; gas?: bigint }): Promise<Hex>;
}

export type SubmitOutcome =
  | { status: 'submitted'; txHash: Hex }
  | { status: 'rejected' }
  | { status: 'blocked'; code: string; message: string }
  | { status: 'failed'; message: string; detail?: string };

/**
 * User pressed "Sign in wallet". Re-checks that the job is still in review and that the material the user saw is
 * the material being sent, then asks the wallet. Wallet rejection (EIP-1193 4001) ends the job as `rejected`.
 */
export async function authorizeAndSubmit(jobs: JobStore, jobId: string, reviewedMaterial: Material, tx: BuiltTx, wallet: WalletPort, now: () => number = Date.now): Promise<SubmitOutcome> {
  const cur = jobs.get(jobId);
  if (!cur) return { status: 'blocked', code: 'unknown_job', message: 'This review no longer exists.' };
  if (cur.job.state !== 'review') return { status: 'blocked', code: 'not_in_review', message: `This transaction is ${cur.job.state}; review it again.` };
  const digest = materialDigest(reviewedMaterial);
  if (digest !== materialDigest(cur.job.material)) return { status: 'blocked', code: 'digest_mismatch', message: 'The transaction changed after you reviewed it.' };
  // Bind EVERY field the wallet will sign to the reviewed material: to, chain, calldata and value (RT-WEB-01). A tx
  // object that drifted from its material (rebuilt plan, stale prop) must never reach the wallet.
  if (!txMatchesMaterial(tx, cur.job.material)) {
    return { status: 'blocked', code: 'payload_mismatch', message: 'The built transaction does not match the reviewed one.' };
  }
  let binding: SessionBinding;
  try {
    binding = wallet.binding();
  } catch {
    return { status: 'blocked', code: 'disconnected', message: 'Wallet not connected.' };
  }
  if (binding.chainId !== tx.chainId) return { status: 'blocked', code: 'wrong_chain', message: `Wallet is on chain ${binding.chainId}.` };
  if (binding.account.toLowerCase() !== cur.job.material.from.toLowerCase()) return { status: 'blocked', code: 'wrong_account', message: 'The active wallet account is not the reviewed sender.' };
  const conf = jobs.dispatch(jobId, { type: 'USER_CONFIRMED', reviewedDigest: digest }, now());
  if (!conf.ok) return { status: 'blocked', code: conf.code, message: conf.message };
  try {
    const hash = await wallet.send(binding, { to: tx.to, data: tx.data, value: tx.value, ...(tx.gas !== undefined ? { gas: tx.gas } : {}) });
    const ev: TxEvent = cur.job.flow === 'bridge' ? { type: 'SOURCE_SUBMITTED', txHash: hash } : { type: 'SUBMITTED', txHash: hash };
    jobs.dispatch(jobId, ev, now());
    return { status: 'submitted', txHash: hash };
  } catch (e) {
    if (e instanceof WalletSessionError && e.code === 'user_rejected') {
      jobs.dispatch(jobId, { type: 'USER_REJECTED' }, now());
      return { status: 'rejected' };
    }
    const code = (e as { code?: unknown }).code;
    if (code === 4001) {
      jobs.dispatch(jobId, { type: 'USER_REJECTED' }, now());
      return { status: 'rejected' };
    }
    // A revert in plain words ("The price expired. Get a new price."); the raw error stays in `detail`.
    const t = txErrorText(e);
    const raw = (e as { detail?: unknown }).detail;
    const detail = t.detail ?? (typeof raw === 'string' ? raw : undefined);
    jobs.dispatch(jobId, { type: 'VALIDATION_FAILED', code: e instanceof WalletSessionError ? e.code : 'wallet_error', message: t.message }, now());
    return detail ? { status: 'failed', message: t.message, detail } : { status: 'failed', message: t.message };
  }
}
