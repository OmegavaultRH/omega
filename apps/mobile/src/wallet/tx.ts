/**
 * Transactions from the built-in wallet: prepare (nonce, gas, EIP-1559 fees), simulate (eth_call at the latest block),
 * sign on the phone, broadcast to the chain's official RPC (chain id checked by @omega/chain), then watch for the
 * receipt. A job in Activity follows every step; the state words come from @omega/domain's lifecycle.
 *
 * Nothing is sent without: (1) a review the user saw, (2) a passing simulation, (3) Face ID / fingerprint or the
 * password. A failed read is shown as unknown, never as zero.
 */
import { formatEther, type Hex } from 'viem';
import { createJob, materialDigest, newIdempotencyKey, transition, type Job, type JobKind, type Material, type TxEvent } from '@omega/domain';
import { readClientFor } from '../chain/reads';
import { saveJob } from '../state/store';
import { withSigner, type WalletAuth } from './service';

export interface TxIntent {
  chainId: number;
  from: `0x${string}`;
  to: `0x${string}`;
  data?: Hex;
  value?: bigint;
  /** Plain-language name for Activity and the review ("Send ETH", "Approve USDG"). */
  title: string;
  kind: JobKind;
  material: Material;
}

export interface PreparedTx {
  intent: TxIntent;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Upper bound of the network fee (gas × maxFeePerGas). */
  maxNetworkFee: bigint;
  block: bigint;
  simulation: { ok: true } | { ok: false; reason: string };
  balance: bigint;
  preparedAt: number;
}

const short = (e: unknown) => (e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message.split('\n')[0]! : String(e)).slice(0, 220);

export async function prepareTx(intent: TxIntent): Promise<PreparedTx> {
  const rc = readClientFor(intent.chainId);
  const c = rc.client;
  // Never a cached head (viem caches it for up to 4 s): the step after a confirmed one (deposit then withdraw, a vault
  // withdrawal's fee step) must be simulated at a block that includes it.
  const block = await c.getBlockNumber({ cacheTime: 0 });
  const [nonce, fees, balance] = await Promise.all([c.getTransactionCount({ address: intent.from, blockTag: 'pending' }), c.estimateFeesPerGas(), c.getBalance({ address: intent.from })]);
  let simulation: PreparedTx['simulation'] = { ok: true };
  let gas = 0n;
  try {
    await c.call({ account: intent.from, to: intent.to, data: intent.data, value: intent.value ?? 0n, blockNumber: block });
    gas = await c.estimateGas({ account: intent.from, to: intent.to, data: intent.data, value: intent.value ?? 0n });
    gas = (gas * 120n) / 100n; // 20% headroom; unused gas is not charged
  } catch (e) {
    simulation = { ok: false, reason: short(e) };
  }
  const maxFeePerGas = fees.maxFeePerGas ?? 0n;
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n;
  const maxNetworkFee = gas * maxFeePerGas;
  if (simulation.ok && balance < maxNetworkFee + (intent.value ?? 0n)) simulation = { ok: false, reason: `Not enough ETH for this and the network fee (you have ${formatEther(balance)} ETH).` };
  return { intent, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, maxNetworkFee, block, simulation, balance, preparedAt: Date.now() };
}

/** Prepared transactions go stale: re-prepare after this long. */
export const PREPARED_TTL_MS = 45_000;

function newJob(intent: TxIntent, prepared: PreparedTx): Job {
  const now = Date.now();
  let job = createJob({ id: `${intent.kind}-${now.toString(36)}`, idempotencyKey: newIdempotencyKey(), kind: intent.kind, material: intent.material, now });
  for (const ev of [{ type: 'START_VALIDATION' } as const, { type: 'SIMULATED', block: prepared.block } as const, { type: 'OPEN_REVIEW' } as const]) {
    const r = transition(job, ev, now);
    if (r.ok) job = r.job;
  }
  return job;
}

function step(job: Job, ev: TxEvent): Job {
  const r = transition(job, ev, Date.now());
  return r.ok ? r.job : job;
}

export type SendProgress = { stage: 'signing' } | { stage: 'sent'; hash: Hex; job: Job } | { stage: 'confirmed'; hash: Hex; block: bigint; job: Job } | { stage: 'failed'; hash?: Hex; reason: string; job?: Job };

/**
 * Sign and broadcast a prepared transaction, then wait for the receipt. `onProgress` drives the UI. Returns the final
 * progress. The signature happens on the phone; the key is decrypted only inside withSigner.
 */
export async function signAndSend(p: PreparedTx, auth: WalletAuth, onProgress: (s: SendProgress) => void): Promise<SendProgress> {
  if (!p.simulation.ok) return { stage: 'failed', reason: p.simulation.reason };
  if (Date.now() - p.preparedAt > PREPARED_TTL_MS) return { stage: 'failed', reason: 'This review is out of date. Check it again.' };
  const rc = readClientFor(p.intent.chainId);
  let job = newJob(p.intent, p);
  job = step(job, { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(job.material) });
  onProgress({ stage: 'signing' });
  let hash: Hex;
  try {
    const serialized = await withSigner(auth, p.intent.from, (account) =>
      account.signTransaction({ chainId: p.intent.chainId, type: 'eip1559', to: p.intent.to, data: p.intent.data, value: p.intent.value ?? 0n, nonce: p.nonce, gas: p.gas, maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas }),
    );
    hash = await rc.client.sendRawTransaction({ serializedTransaction: serialized });
  } catch (e) {
    const out: SendProgress = { stage: 'failed', reason: short(e) };
    onProgress(out);
    return out;
  }
  // A job whose material names a destination chain is a bridge job: its lifecycle uses the source-side events.
  const bridge = job.flow === 'bridge';
  job = step(job, bridge ? { type: 'SOURCE_SUBMITTED', txHash: hash } : { type: 'SUBMITTED', txHash: hash });
  await saveJob(job).catch(() => undefined);
  onProgress({ stage: 'sent', hash, job });
  try {
    const receipt = await rc.client.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 2_000 });
    if (receipt.status !== 'success') {
      job = step(job, { type: 'REVERTED', message: 'The transaction ran but was reverted on chain.' });
      await saveJob(job).catch(() => undefined);
      const out: SendProgress = { stage: 'failed', hash, reason: 'Reverted on chain. Only the network fee was used.', job };
      onProgress(out);
      return out;
    }
    if (bridge) job = step(job, { type: 'SOURCE_FINALIZED', block: receipt.blockNumber });
    else {
      job = step(job, { type: 'INCLUDED', block: receipt.blockNumber });
      job = step(job, { type: 'FINALIZED', block: receipt.blockNumber });
    }
    await saveJob(job).catch(() => undefined);
    const out: SendProgress = { stage: 'confirmed', hash, block: receipt.blockNumber, job };
    onProgress(out);
    return out;
  } catch (e) {
    const out: SendProgress = { stage: 'failed', hash, reason: `Sent, but we could not confirm it yet: ${short(e)}. Check Activity.`, job };
    onProgress(out);
    return out;
  }
}
