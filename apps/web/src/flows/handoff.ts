/**
 * Extension → web app signing handoff.
 * The URL fragment carries only a job id, a 32-hex single-use token and the extension id. Everything else is
 * fetched from the extension over externally_connectable and re-validated here before a full review. The page
 * never signs on its own, refuses a second signature for the same job on this device, and reports the wallet's
 * hash back with `handoff.report`.
 *
 * Chains: Robinhood Chain (mainnet, testnet, local devnet), its parent chain for verified canonical-bridge entry points,
 * and Base (8453) where this build offers Base (baseHandoffOffered: the same capability cells as a Base send). A Base
 * transaction is test-run from the reviewed sender before the wallet opens and carries an explicit gas limit from that
 * estimate, below Base's 2^24 per-transaction cap (prepareHandoffGas); a revert is shown in plain words and nothing can
 * be signed. The payload commitment stays over (chainId, to, value, keccak(data)): the gas limit is not part of what
 * the extension reviewed, and the write gate checks it separately.
 */
import { z } from 'zod';
import { decodeErrorResult, encodeAbiParameters, keccak256, parseAbi, type Hex, type PublicClient } from 'viem';
import { ACROSS_SPOKE_POOLS, canonicalBridgeForParent, explainAgentRevert, TX_GAS_CAP, decodeFeeWrapperCall, decodeHoodLockCall, isOmegaFeeWrapper, getChain, getReadableChain, HOODLOCK_DEPLOYMENTS, isCanonicalBridgeTarget, isRelayDepository } from '@omega/chain';
import type { JobKind } from '@omega/domain';
import type { AnalysisReport } from '@omega/security';
import type { BuiltTx } from './swap.ts';
import { load, save, type KV, kv } from '../lib/persist.ts';
import { baseHandoffOffered, remoteHandoffOffered } from './multichain.ts';
import { NEXT_NETWORKS } from '@omega/domain';

const BASE_CHAIN_ID = 8453;

export interface HandoffParams {
  jobId: string;
  token: string;
  ext: string;
}

const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN = /^[0-9a-f]{32}$/;
const EXT_ID = /^[a-p]{32}$/;

/** Parse `#job=…&t=…&ext=…`. Returns null for anything malformed (nothing from the URL is trusted beyond this). */
export function parseHandoffFragment(hash: string): HandoffParams | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const jobId = p.get('job') ?? '';
  const token = p.get('t') ?? '';
  const ext = p.get('ext') ?? '';
  if (!JOB_ID.test(jobId) || !TOKEN.test(token) || !EXT_ID.test(ext)) return null;
  return { jobId, token, ext };
}

/**
 * Extension ids this build will talk to (threat model G-W4). `handoff.get` is only ever sent to one of these:
 * a link that names any other id is refused before anything is requested, so another installed extension
 * cannot answer with a crafted transaction.
 *  - VITE_EXTENSION_IDS: comma-separated published OMEGA ids (empty: every link is refused).
 *  - VITE_EXTENSION_DEV_ID: the unpacked dev build's id (derived by Chrome from the checkout path); read
 *    only in non-production modes.
 */
export function configuredExtensionIds(env: { VITE_EXTENSION_IDS?: string; VITE_EXTENSION_DEV_ID?: string; MODE?: string } = import.meta.env): string[] {
  const ids = (env.VITE_EXTENSION_IDS ?? '').split(',').map((s) => s.trim());
  if (env.MODE !== 'production') ids.push((env.VITE_EXTENSION_DEV_ID ?? '').trim());
  return [...new Set(ids.filter((s) => EXT_ID.test(s)))];
}

export type ExtensionCheck = { ok: true } | { ok: false; reason: 'none_configured' | 'unknown_id'; message: string };

export function checkExtensionId(ext: string, allowed: readonly string[]): ExtensionCheck {
  if (allowed.length === 0) return { ok: false, reason: 'none_configured', message: 'No OMEGA extension id is configured for this build (store listings are coming), so this page talks to no extension. Nothing was requested.' };
  if (!allowed.includes(ext)) return { ok: false, reason: 'unknown_id', message: `The link names extension ${ext}, which is not an OMEGA extension known to this build. Nothing was requested from it. Open the handoff again from the OMEGA extension itself.` };
  return { ok: true };
}

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const HandoffDataSchema = z
  .object({
    jobId: z.string().regex(JOB_ID),
    tx: z.object({ to: addr, data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/).max(2 + 2 * 128 * 1024), value: z.string().regex(/^\d{1,78}$/), chainId: z.number().int().positive() }).strict(),
    from: addr,
    summary: z.string().max(300),
    expiresAt: z.number().int(),
    reviewedDigest: z.string().max(80),
  })
  .strict();
export type HandoffData = z.infer<typeof HandoffDataSchema>;

export const ExtResponseSchema = z.union([
  z.object({ ok: z.literal(true), data: z.unknown() }).passthrough(),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string().max(40), message: z.string().max(300) }).passthrough() }).passthrough(),
]);

export type HandoffProblem =
  | 'job_mismatch'
  | 'expired'
  | 'unsupported_chain'
  | 'not_reviewed'
  | 'value_too_large';

export interface Validated {
  data: HandoffData;
  tx: BuiltTx;
  from: `0x${string}`;
  /** Our own commitment to the exact payload (chainId, to, value, keccak(data)). Printed for comparison. */
  commitment: Hex;
  problems: HandoffProblem[];
}

export const PROBLEM_TEXT: Record<HandoffProblem, string> = {
  job_mismatch: 'The extension answered for a different job.',
  expired: 'This handoff expired. Review it again in the extension.',
  unsupported_chain: 'The transaction is for a chain this app does not support here.',
  not_reviewed: 'The extension has no record that you reviewed this transaction.',
  value_too_large: 'The value is not a valid amount.',
};

export function payloadCommitment(tx: BuiltTx): Hex {
  return keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }], [BigInt(tx.chainId), tx.to, tx.value, keccak256(tx.data)]));
}

/** Re-derive the transaction from the extension's answer and list every reason it must not be signed. */
export function validateHandoff(raw: unknown, params: HandoffParams, now: number, opts: { base?: boolean; next?: (chainId: number) => boolean } = {}): { ok: true; v: Validated } | { ok: false; error: string } {
  const base = opts.base ?? baseHandoffOffered();
  const p = HandoffDataSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: 'The extension returned a malformed transaction. Nothing can be signed.' };
  const d = p.data;
  const problems: HandoffProblem[] = [];
  if (d.jobId !== params.jobId) problems.push('job_mismatch');
  if (now >= d.expiresAt) problems.push('expired');
  // Parent-chain (Ethereum / Sepolia) payloads are accepted only for a verified canonical-bridge entry point.
  // The Omega official-bridge contract on Ethereum counts as a canonical-bridge entry point (it calls the Inbox / router).
  const parentOk = !!canonicalBridgeForParent(d.tx.chainId) && (isCanonicalBridgeTarget(d.tx.chainId, d.tx.to) || isOmegaFeeWrapper(d.tx.chainId, d.tx.to));
  // Base only where this build offers it; the next networks (Arbitrum One, OP Mainnet, Ethereum outside the bridge, …)
  // only once their core is deployed and this build offers them (remoteHandoffOffered); every other chain is refused.
  const next = NEXT_NETWORKS.map((n) => n.chainId).filter((id) => (opts.next ?? remoteHandoffOffered)(id));
  const chains = [4663, 46630, 31337, ...(base ? [BASE_CHAIN_ID] : []), ...next];
  if (!parentOk && (!chains.includes(d.tx.chainId) || !safeChain(d.tx.chainId))) problems.push('unsupported_chain');
  if (!/^0x[0-9a-fA-F]{64}$/.test(d.reviewedDigest)) problems.push('not_reviewed');
  const value = BigInt(d.tx.value);
  if (value >= 2n ** 256n) problems.push('value_too_large');
  const tx: BuiltTx = { chainId: d.tx.chainId, to: d.tx.to.toLowerCase() as `0x${string}`, data: d.tx.data.toLowerCase() as Hex, value };
  return { ok: true, v: { data: d, tx, from: d.from.toLowerCase() as `0x${string}`, commitment: payloadCommitment(tx), problems } };
}

/** Highest gas limit a Base handoff transaction gets: below Base's 2^24 per-transaction cap, with headroom. */
export const HANDOFF_GAS_LIMIT_CAP = 16_000_000n;

/** The gas limit for an estimate: +30 % and 30,000, at most HANDOFF_GAS_LIMIT_CAP. An estimate at or above the cap is refused. */
export function handoffGasLimit(estimate: bigint): bigint | null {
  if (estimate <= 0n || estimate >= HANDOFF_GAS_LIMIT_CAP) return null;
  const g = (estimate * 13n) / 10n + 30_000n;
  return g < HANDOFF_GAS_LIMIT_CAP ? g : HANDOFF_GAS_LIMIT_CAP;
}

/** Chains whose handoff transactions carry an explicit gas limit from the page's own estimate (Base: the 2^24 cap). */
export const needsHandoffGas = (chainId: number): boolean => chainId === BASE_CHAIN_ID || (NEXT_NETWORKS.some((n) => n.chainId === chainId) && remoteHandoffOffered(chainId));

/** Reads the revert data from a viem error, if any. */
function revertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    const raw = (cur as { raw?: unknown }).raw;
    if (typeof raw === 'string' && raw.startsWith('0x')) return raw as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** A revert in plain words: a require message as written, an agent wallet error explained, else the error selector. */
function revertReason(data: Hex): string {
  if (data.startsWith('0x08c379a0')) {
    try {
      return String(decodeErrorResult({ abi: parseAbi(['error Error(string)']), data }).args[0]);
    } catch {
      /* fall through */
    }
  }
  return explainAgentRevert(data);
}

export type HandoffGas = { ok: true; gas: bigint; estimate: bigint } | { ok: false; message: string };

/**
 * Test-run the handed-off transaction from the reviewed sender (eth_estimateGas with `from`) and derive its gas limit.
 * A revert comes back in plain words (agent wallet errors, Error(string), else the error selector); nothing is signed.
 */
export async function prepareHandoffGas(client: Pick<PublicClient, 'estimateGas'>, from: `0x${string}`, tx: BuiltTx): Promise<HandoffGas> {
  let estimate: bigint;
  try {
    estimate = await client.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value });
  } catch (e) {
    const data = revertData(e);
    const why = data ? revertReason(data) : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.split('\n')[0] ?? 'unknown error');
    return { ok: false, message: `This transaction would fail: ${why}. Nothing can be signed. Review it again in the extension.` };
  }
  const gas = handoffGasLimit(estimate);
  if (gas === null || gas >= TX_GAS_CAP) return { ok: false, message: `This transaction needs ${estimate} gas, above what one ${tx.chainId === BASE_CHAIN_ID ? 'Base' : (NEXT_NETWORKS.find((n) => n.chainId === tx.chainId)?.name ?? 'Base')} transaction may use (${TX_GAS_CAP}). Nothing can be signed.` };
  return { ok: true, gas, estimate };
}

function safeChain(id: number): boolean {
  try {
    return id === BASE_CHAIN_ID || NEXT_NETWORKS.some((n) => n.chainId === id) ? getReadableChain(id)?.id === id : !!getChain(id);
  } catch {
    return false;
  }
}

/** Job kind for the local mirror record (only labels Activity; the extension owns the real job). */
export function kindFor(data: Hex, to?: `0x${string}`): JobKind {
  const sel = data.slice(0, 10);
  if (data === '0x') return 'transfer';
  // HoodLock: only at a known locker address (withdraw(uint256) shares its selector with WETH.withdraw).
  if (to && Object.values(HOODLOCK_DEPLOYMENTS).some((d) => d.address.toLowerCase() === to.toLowerCase())) {
    const h = decodeHoodLockCall(data);
    if (h?.fn === 'lock') return 'hoodlock_lock';
    if (h?.fn === 'extend') return 'hoodlock_extend';
    if (h?.fn === 'withdraw') return 'hoodlock_withdraw';
  }
  if (sel === '0x095ea7b3') return 'approve';
  // Omega fee contracts, only at a deployed address: bridge wrappers → bridge; the send router → transfer.
  if (to) {
    for (const chainId of [4663, 1]) {
      if (!isOmegaFeeWrapper(chainId, to)) continue;
      const w = decodeFeeWrapperCall(data);
      if (w?.fn === 'send' || w?.fn === 'sendStealth') return 'transfer';
      if (w) return 'bridge';
    }
  }
  // Partner bridges, only at a pinned target: Across SpokePool depositV3 / deposit; Relay depository deposits.
  if (to && Object.values(ACROSS_SPOKE_POOLS).some((p) => p.address.toLowerCase() === to.toLowerCase()) && (sel === '0x7b939232' || sel === '0xad5425c6')) return 'bridge';
  if (to && isRelayDepository(4663, to) && (sel === '0x49290c1c' || sel === '0xe8017952')) return 'bridge';
  // Canonical bridge: withdrawEth, depositEth, L1/L2 outboundTransfer; Outbox claim; retryable redeem.
  if (sel === '0x25e16063' || sel === '0x439370b1' || sel === '0xd2ce7d65' || sel === '0x7b3a3c8b') return 'bridge';
  if (sel === '0x08635a95') return 'bridge_claim';
  if (sel === '0xeda1122c') return 'bridge_redeem';
  if (sel === '0x04e45aaf' || sel === '0x5ae401dc' || sel === '0xac9650d8') return 'swap';
  return 'vault_action';
}

// ---- single use on this device ----
const UsedSchema = z.record(z.string(), z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), chainId: z.number().int(), at: z.number().int() }));

export function usedRecord(jobId: string, storage: KV = kv()): { txHash: `0x${string}`; chainId: number; at: number } | null {
  const r = load('handoffUsed', UsedSchema, {}, storage)[jobId];
  return r ? { ...r, txHash: r.txHash as `0x${string}` } : null;
}

/** Record the hash for this job. A second, different hash is refused (single use per job). */
export function markUsed(jobId: string, txHash: `0x${string}`, chainId: number, now = Date.now(), storage: KV = kv()): void {
  const all = load('handoffUsed', UsedSchema, {}, storage);
  const prev = all[jobId];
  if (prev && prev.txHash.toLowerCase() !== txHash.toLowerCase()) throw new Error('A different transaction was already signed for this job.');
  save('handoffUsed', { ...all, [jobId]: { txHash, chainId, at: prev?.at ?? now } }, storage);
}

// ---- channel ----
export type ExtResponse = z.infer<typeof ExtResponseSchema>;

interface ChromeRuntimeLike {
  sendMessage(ext: string, msg: unknown, cb: (r: unknown) => void): void;
  lastError?: { message?: string };
}

export function extensionRuntime(w: unknown = typeof window !== 'undefined' ? window : undefined): ChromeRuntimeLike | null {
  const rt = (w as { chrome?: { runtime?: ChromeRuntimeLike } } | undefined)?.chrome?.runtime;
  return rt && typeof rt.sendMessage === 'function' ? rt : null;
}

export function sendToExtension(rt: ChromeRuntimeLike, ext: string, type: 'handoff.get' | 'handoff.report' | 'handoff.reject', payload: Record<string, unknown>, timeoutMs = 8_000): Promise<ExtResponse> {
  const id = `web_${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, error: { code: 'unavailable', message: 'The extension did not answer.' } }), timeoutMs);
    try {
      rt.sendMessage(ext, { v: 1, id, type, payload }, (r) => {
        clearTimeout(t);
        const err = rt.lastError?.message;
        if (err) return resolve({ ok: false, error: { code: 'unavailable', message: err } });
        const p = ExtResponseSchema.safeParse(r);
        resolve(p.success ? p.data : { ok: false, error: { code: 'malformed', message: 'Unexpected answer from the extension.' } });
      });
    } catch (e) {
      clearTimeout(t);
      resolve({ ok: false, error: { code: 'unavailable', message: (e as Error).message } });
    }
  });
}

/**
 * Permissions the transaction grants, from every decoded (sub)call. Looking only at a top-level `approve` showed
 * "no permissions" for setApprovalForAll, increaseAllowance, Permit2 approve or an approval inside a multicall
 * (red team RT-W1).
 */
export function grantedPermissions(analysis: Pick<AnalysisReport, 'findings'> | null): string[] {
  if (!analysis) return [];
  const out: string[] = [];
  for (const f of analysis.findings) {
    if (f.category === 'unlimited_approval') out.push(`Unlimited token approval to ${f.evidence.spender ?? 'a spender'}, see the findings`);
    else if (f.category === 'operator_approval') out.push(`Operator for every item in ${f.evidence.target ?? 'a collection'}, see the findings`);
    else if (f.category === 'approval' && f.severity !== 'info') out.push(`Token approval to ${f.evidence.spender ?? 'a spender'}, see the findings`);
  }
  return [...new Set(out)];
}
