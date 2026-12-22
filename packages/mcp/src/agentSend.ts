/**
 * Signing an agent batch in two steps, for callers that must record the transaction before it is broadcast
 * (strategies and paid requests): `signAgentBatch` runs the same checks as omega_agent_execute (signer on, a supported
 * chain, prepareExecute: factory origin, active agent, the local policy mirror, the remaining caps and a simulation),
 * then signs; `broadcastSigned` sends the exact signed bytes; `resolveSigned` tells, after a crash or a timeout,
 * whether those bytes were mined, are still pending, or can never be mined (their nonce was used by another
 * transaction). Re-sending the same signed bytes can never execute twice: the nonce is part of the signature.
 *
 * Nothing here returns or logs key material; errors carry only the first line of the node's answer, with long hex cut.
 */
import { getAddress, keccak256, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import { formatUnits } from '@omega/domain';
import { AGENT_CHAINS, AGENT_GAS_LIMIT_CAP, agentChainList, AgentWalletError, agentWalletFactoryV2For, prepareExecute, type Call, type PreparedExecute } from './agentWallet.ts';
import { AgentSignerError, loadAgentAccount, signerEnabled } from './agentSigner.ts';

type Env = Record<string, string | undefined>;

export interface SignedBatch {
  ok: true;
  chainId: number;
  wallet: Address;
  agent: Address;
  hash: Hex;
  raw: Hex;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  prepared: PreparedExecute;
}
export interface RefusedBatch {
  ok: false;
  refused: string;
  reason: string;
}

/**
 * One signing flow at a time in this process. Every tool that signs with an agent key (omega_agent_execute,
 * omega_agent_propose, omega_agent_proposal_cancel, strategy runs and paid requests) takes its nonce, signs, sends and
 * waits inside this lock, so two flows never pick the same nonce or simulate against a state the other is changing.
 */
let signingChain: Promise<unknown> = Promise.resolve();
export function withAgentSigningLock<T>(fn: () => Promise<T>): Promise<T> {
  const p = signingChain.then(fn, fn);
  signingChain = p.catch(() => undefined);
  return p;
}

/** Nonces of `agent` signed but not mined yet ('pending' above 'latest'); 0 where the RPC does not track the pool. */
export async function unminedCount(client: PublicClient, agent: Address): Promise<number> {
  const [pending, latest] = await Promise.all([client.getTransactionCount({ address: agent, blockTag: 'pending' }), client.getTransactionCount({ address: agent, blockTag: 'latest' })]);
  return pending > latest ? pending - latest : 0;
}

export function sanitizeError(e: unknown): string {
  const m = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message.split('\n')[0]) : String(e);
  return String(m ?? 'unknown error').replace(/0x[0-9a-fA-F]{64,}/g, '0x…').slice(0, 200);
}

/** The checks of omega_agent_execute, then a signature over the batch. Nothing is sent. */
export async function signAgentBatch(
  client: PublicClient,
  i: { chainId: number; wallet: Address; calls: Call[]; factory: Address | undefined; env: Env; agent?: string },
  fmt?: (a: string, v: bigint) => string,
): Promise<SignedBatch | RefusedBatch> {
  if (!signerEnabled(i.env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
  if (!AGENT_CHAINS[i.chainId]) throw new AgentWalletError(`Agent wallets run on ${agentChainList()}; not chain ${i.chainId}.`);
  const account = loadAgentAccount(i.env, i.agent);
  const p = await prepareExecute(client, { chainId: i.chainId, wallet: i.wallet, agent: account.address, calls: i.calls, factory: i.factory, factoryV2: agentWalletFactoryV2For(i.chainId, i.env) }, fmt);
  if (!p.ok) return p;
  const [nonce, block, tip, bal] = await Promise.all([client.getTransactionCount({ address: account.address, blockTag: 'pending' }), client.getBlock(), client.estimateMaxPriorityFeePerGas().catch(() => 0n), client.getBalance({ address: account.address })]);
  let gas = (p.gasEstimate * 125n) / 100n + 20_000n;
  if (gas > AGENT_GAS_LIMIT_CAP) gas = AGENT_GAS_LIMIT_CAP;
  const maxFee = (block.baseFeePerGas ?? 0n) * 2n + tip;
  if (bal < gas * maxFee) return { ok: false, refused: 'agent key needs gas', reason: `The agent key ${account.address} holds ${formatUnits(bal, 18)} ETH; this needs up to ${formatUnits(gas * maxFee, 18)} ETH for gas on chain ${i.chainId}.` };
  let raw: Hex;
  try {
    raw = await account.signTransaction({ type: 'eip1559', chainId: i.chainId, nonce, to: p.wallet, data: p.transaction.data, value: 0n, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });
  } catch (e) {
    throw new AgentSignerError(`Signing failed: ${sanitizeError(e)}`);
  }
  return { ok: true, chainId: i.chainId, wallet: p.wallet, agent: getAddress(account.address), hash: keccak256(raw), raw, nonce, gas, maxFeePerGas: maxFee, prepared: p };
}

/** Sends signed bytes. "Already known" counts as sent (same bytes, same hash). */
export async function broadcastSigned(client: PublicClient, raw: Hex): Promise<{ ok: true } | { ok: false; reason: string; nonceUsed: boolean }> {
  try {
    await client.sendRawTransaction({ serializedTransaction: raw });
    return { ok: true };
  } catch (e) {
    const m = sanitizeError(e);
    if (/already known|known transaction|already imported|alreadyknown/i.test(m)) return { ok: true };
    return { ok: false, reason: m, nonceUsed: /nonce too low|nonce has already been used|NonceTooLow/i.test(m) };
  }
}

export type SignedState = { state: 'mined'; receipt: TransactionReceipt } | { state: 'pending' } | { state: 'unknown' } | { state: 'dead' };

/**
 * Where a signed transaction stands: mined (with its receipt), pending (the node has it), dead (its nonce was used by
 * another transaction, so these bytes can never be mined) or unknown (never reached the node: safe to re-send the
 * same bytes, which can at most execute once).
 */
export async function resolveSigned(client: PublicClient, r: { hash: Hex; agent: Address; nonce: number }): Promise<SignedState> {
  // Only a definite "not found" counts as absent. Any other error (a flaky RPC) is thrown, so the caller retries
  // later: reading a failed request as "absent" could call a MINED transaction dead and let the run happen twice.
  const absent = (e: unknown) => {
    if (e instanceof Error && /could not be found|not found/i.test(`${e.name} ${e.message}`)) return null;
    throw e;
  };
  const receipt = await client.getTransactionReceipt({ hash: r.hash }).catch(absent);
  if (receipt) return { state: 'mined', receipt };
  const tx = await client.getTransaction({ hash: r.hash }).catch(absent);
  if (tx) return { state: 'pending' };
  const used = await client.getTransactionCount({ address: r.agent, blockTag: 'latest' });
  // The nonce is used, but not by our hash (no receipt above): check once more in case it was mined in between.
  if (used > r.nonce) {
    const again = await client.getTransactionReceipt({ hash: r.hash }).catch(absent);
    return again ? { state: 'mined', receipt: again } : { state: 'dead' };
  }
  return { state: 'unknown' };
}

/** Waits for a receipt up to `timeoutMs`; null on timeout (the caller keeps the record and resolves it later). */
export async function waitMined(client: PublicClient, hash: Hex, timeoutMs: number): Promise<TransactionReceipt | null> {
  try {
    return await client.waitForTransactionReceipt({ hash, timeout: timeoutMs });
  } catch (e) {
    if (e instanceof Error && /timed out|Timeout/i.test(e.name + e.message)) return null;
    throw e;
  }
}
