/**
 * Founder deployment engine for /admin/deploy. Executes a plan made by contracts/script/deploy/plan.mjs, one wallet
 * prompt per step, in order, never skipping, and stops at the first mismatch. Every read goes through the connected
 * wallet's own provider (the node the wallet signs against). No server, no key: the wallet signs.
 *
 * Exactness: each step is sent with exactly the plan's data, value and nonce (gas from a fresh estimate + margin),
 * then the mined transaction is read back and compared field by field (sender, nonce, recipient, data, value), the
 * created address must equal the prediction and its runtime code must match the plan's (masked) code hash.
 */
import { REMOTE_CHAINS, addressLabel, checkRuntimeCode, decodeStepCall, sameAddress, type DeployPlan, type PlanPhase, type PlanStep, type VerificationRead } from '@omega/chain';
import type { Eip1193Provider } from '@omega/chain';
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, formatEther, keccak256, numberToHex, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import { load, save } from '../lib/persist.ts';

export type Rpc = Pick<Eip1193Provider, 'request'>;

export const GAS_MARGIN_PCT = 25n;

const q = async <T = unknown>(rpc: Rpc, method: string, params: unknown[] = []): Promise<T> => (await rpc.request({ method, params })) as T;
const big = (h: unknown): bigint => (typeof h === 'string' && /^0x[0-9a-fA-F]*$/.test(h) ? BigInt(h === '0x' ? 0 : h) : 0n);

// ------------------------------------------------------------------------------------------------ progress (localStorage)

const StepStateSchema = z.object({
  status: z.enum(['signing', 'sent', 'done', 'failed']),
  hash: z.string().optional(),
  block: z.number().optional(),
  gasLimit: z.string().optional(),
  contractAddress: z.string().nullable().optional(),
  recovered: z.boolean().optional(),
  error: z.string().optional(),
  at: z.number(),
});
export type StepState = z.infer<typeof StepStateSchema>;

const ProgressSchema = z.object({
  planHash: z.string(),
  steps: z.record(z.string(), StepStateSchema),
  stopped: z.object({ step: z.number(), reason: z.string() }).nullable(),
  completedAt: z.number().nullable(),
});
export type Progress = z.infer<typeof ProgressSchema>;

export const progressKey = (planHash: string) => `deploy.progress.${planHash.toLowerCase()}`;
export const emptyProgress = (planHash: string): Progress => ({ planHash, steps: {}, stopped: null, completedAt: null });
export const loadProgress = (planHash: string): Progress => {
  const p = load(progressKey(planHash), ProgressSchema, emptyProgress(planHash));
  return p.planHash.toLowerCase() === planHash.toLowerCase() ? p : emptyProgress(planHash);
};
export const saveProgress = (p: Progress): void => save(progressKey(p.planHash), p);

export const allSteps = (plan: DeployPlan): PlanStep[] => plan.phases.flatMap((p) => p.steps);

/** Number of leading steps that are done. Steps are strictly sequential: a gap is impossible by construction. */
export function completedCount(plan: DeployPlan, p: Progress): number {
  let n = 0;
  for (const s of allSteps(plan)) {
    if (p.steps[s.index]?.status === 'done') n++;
    else break;
  }
  return n;
}

// ------------------------------------------------------------------------------------------------ preflight

export interface ChainState {
  chainId: number | null;
  account: string | null;
  nonceLatest: number | null;
  noncePending: number | null;
  balance: bigint | null;
  gasPrice: bigint | null;
  readAt: number;
}

export async function readChainState(rpc: Rpc, plan: DeployPlan): Promise<ChainState> {
  const chainHex = await q<string>(rpc, 'eth_chainId');
  const accounts = await q<string[]>(rpc, 'eth_accounts').catch(() => []);
  const chainId = Number.parseInt(chainHex, 16);
  const onChain = chainId === plan.chainId;
  const [nl, np, bal, gp] = onChain
    ? await Promise.all([
        q<string>(rpc, 'eth_getTransactionCount', [plan.deployer, 'latest']),
        q<string>(rpc, 'eth_getTransactionCount', [plan.deployer, 'pending']).catch(() => null),
        q<string>(rpc, 'eth_getBalance', [plan.deployer, 'latest']),
        q<string>(rpc, 'eth_gasPrice').catch(() => null),
      ])
    : [null, null, null, null];
  return {
    chainId,
    account: accounts[0]?.toLowerCase() ?? null,
    nonceLatest: nl === null ? null : Number(big(nl)),
    noncePending: np === null ? null : Number(big(np)),
    balance: bal === null ? null : big(bal),
    gasPrice: gp === null ? null : big(gp),
    readAt: Date.now(),
  };
}

/** The network a plan deploys to, by name: Robinhood Chain plans, the Ethereum plans, Base and the next networks. */
const DEPLOY_CHAIN_NAMES: Readonly<Record<number, string>> = { 1: 'Ethereum', ...Object.fromEntries(REMOTE_CHAINS.map((c) => [c.chainId, c.name])) };
export const deployChainName = (chainId: number): string => DEPLOY_CHAIN_NAMES[chainId] ?? 'Robinhood Chain';

export interface PreCheck {
  id: 'chain' | 'account' | 'nonce' | 'balance';
  ok: boolean;
  label: string;
  detail: string;
}

export function remainingGas(plan: DeployPlan, done: number): bigint {
  return allSteps(plan)
    .slice(done)
    .reduce((n, s) => n + BigInt(s.gasUsedOnFork), 0n);
}

/** All four must pass before any step can be signed. */
export function preflight(plan: DeployPlan, st: ChainState, done: number): PreCheck[] {
  const expectNonce = plan.startNonce + done;
  const need = st.gasPrice !== null ? (remainingGas(plan, done) * st.gasPrice * (100n + GAS_MARGIN_PCT)) / 100n : null;
  const checks: PreCheck[] = [
    st.chainId === plan.chainId
      ? { id: 'chain', ok: true, label: 'Network', detail: `${deployChainName(plan.chainId)} (${plan.chainId})` }
      : { id: 'chain', ok: false, label: 'Network', detail: `Your wallet is on chain ${st.chainId ?? 'unknown'}. Switch it to ${deployChainName(plan.chainId)} (${plan.chainId}).` },
    sameAddress(st.account, plan.deployer)
      ? { id: 'account', ok: true, label: 'Account', detail: `${plan.deployer} (the plan's deployer)` }
      : { id: 'account', ok: false, label: 'Account', detail: `Your wallet's account is ${st.account ?? 'not available'}. This plan can only be signed by ${plan.deployer}. Select that account in your wallet.` },
  ];
  if (st.chainId !== plan.chainId) return checks;
  if (st.nonceLatest === expectNonce && (st.noncePending === null || st.noncePending === expectNonce)) {
    checks.push({ id: 'nonce', ok: true, label: 'Transaction count', detail: `${expectNonce} = start ${plan.startNonce} + ${done} done` });
  } else if (st.nonceLatest !== null && st.nonceLatest === expectNonce && st.noncePending !== null && st.noncePending > expectNonce) {
    checks.push({ id: 'nonce', ok: false, label: 'Transaction count', detail: `A transaction from this account is still pending (pending count ${st.noncePending}, confirmed ${st.nonceLatest}). Wait for it or cancel it in your wallet, then re-check.` });
  } else {
    checks.push({
      id: 'nonce',
      ok: false,
      label: 'Transaction count',
      detail: `On-chain count is ${st.nonceLatest}, the plan expects ${expectNonce} (start ${plan.startNonce} + ${done} done). Something else was sent from this account, or a step was sent outside this page. Every later contract address depends on this number: stop here and generate a new plan.`,
    });
  }
  if (st.balance === null || need === null) checks.push({ id: 'balance', ok: false, label: 'Balance', detail: 'Could not read the balance or the gas price.' });
  else if (st.balance >= need) checks.push({ id: 'balance', ok: true, label: 'Balance', detail: `${fmtEth(st.balance)} ETH, enough for the remaining steps (about ${fmtEth(need)} ETH with a ${GAS_MARGIN_PCT}% margin)` });
  else checks.push({ id: 'balance', ok: false, label: 'Balance', detail: `${fmtEth(st.balance)} ETH. The remaining steps need about ${fmtEth(need)} ETH. Add ETH to ${plan.deployer} on ${deployChainName(plan.chainId)}.` });
  return checks;
}

export function fmtEth(wei: bigint): string {
  const s = formatEther(wei);
  const [i, f = ''] = s.split('.');
  if (i !== '0') return `${i}.${f.slice(0, 4).replace(/0+$/, '') || '0'}`;
  const nz = f.search(/[1-9]/);
  return nz < 0 ? '0' : `0.${f.slice(0, nz + 2)}`;
}

// ------------------------------------------------------------------------------------------------ one step

export class StopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StopError';
  }
}

export function txRequest(plan: DeployPlan, s: PlanStep): Record<string, string> {
  const r: Record<string, string> = { from: plan.deployer, data: s.data, value: numberToHex(BigInt(s.value)), nonce: numberToHex(s.nonce) };
  if (s.to) r.to = s.to;
  return r;
}

/**
 * eth_estimateGas for exactly this step. A failure means the chain would refuse it now: nothing is sent.
 * RT3-P-01: one exception, a privacy pool that someone else already created with exactly the planned config
 * (`alreadyDone`). The step is still sent (it reverts with DuplicatePool and uses up its transaction number, so every
 * later address of the plan stays as planned) and confirmStep accepts that revert.
 */
export async function estimateStep(rpc: Rpc, plan: DeployPlan, s: PlanStep): Promise<{ estimate: bigint; gasLimit: bigint; alreadyDone?: true }> {
  const { nonce: _n, ...req } = txRequest(plan, s);
  let est: bigint;
  try {
    est = big(await q(rpc, 'eth_estimateGas', [req]));
  } catch (e) {
    if (await poolCreatedByOthers(rpc, s)) {
      const g = BigInt(Math.max(s.gasUsedOnFork, 100_000));
      return { estimate: g, gasLimit: (g * (100n + GAS_MARGIN_PCT)) / 100n, alreadyDone: true };
    }
    throw new StopError(`The chain refuses step ${s.index + 1} in simulation (${errText(e)}). Nothing was sent. The chain state differs from the plan: stop and generate a new plan.`);
  }
  return { estimate: est, gasLimit: (est * (100n + GAS_MARGIN_PCT)) / 100n };
}

// ------------------------------------------------------------------------------------------------ RT3-P-01

const POOL_REGISTRY_READS = parseAbi(['function latestPool(bytes32 key) view returns (address)', 'function generations(bytes32 key) view returns (uint32)']);
const POOL_KIND: Record<string, number> = { createPool: 0, createQuantumAuthPool: 1 };

/**
 * PrivacyPoolRegistry.createPool / createQuantumAuthPool are permissionless and the address is CREATE2 of the
 * config (kind, asset, fee, fee sink, ASP postman, minimum) and its generation. So anyone can create the planned pool
 * first: same address, same immutable config, only the registry's `creator` differs. True when exactly that happened:
 * the step creates a pool, the registry's latest pool for this config is the planned address in generation 1, and its
 * code is the planned code.
 */
export async function poolCreatedByOthers(rpc: Rpc, s: PlanStep): Promise<boolean> {
  if (s.kind !== 'call' || !s.to || s.additionalContracts.length !== 1) return false;
  const d = decodeStepCall(s);
  if (!d.ok || !(d.functionName in POOL_KIND)) return false;
  const c = d.args[0] as { asset: Hex; vettingFeeBps: number; feeSink: Hex; aspPostman: Hex; minDeposit: bigint } | undefined;
  if (!c || typeof c !== 'object' || !('aspPostman' in c)) return false;
  const key = keccak256(
    encodeAbiParameters(
      [{ type: 'uint8' }, { type: 'address' }, { type: 'uint16' }, { type: 'address' }, { type: 'address' }, { type: 'uint128' }],
      [POOL_KIND[d.functionName]!, c.asset, c.vettingFeeBps, c.feeSink, c.aspPostman, c.minDeposit],
    ),
  );
  const planned = s.additionalContracts[0]!;
  try {
    const read = async (functionName: 'latestPool' | 'generations') =>
      decodeFunctionResult({ abi: POOL_REGISTRY_READS, functionName, data: await q<Hex>(rpc, 'eth_call', [{ to: s.to, data: encodeFunctionData({ abi: POOL_REGISTRY_READS, functionName, args: [key] }) }, 'latest']) });
    if (!sameAddress(String(await read('latestPool')), planned.address) || Number(await read('generations')) !== 1) return false;
    return checkRuntimeCode(await q<Hex>(rpc, 'eth_getCode', [planned.address, 'latest']), planned.runtimeCode).ok;
  } catch {
    return false;
  }
}

export const errText = (e: unknown): string => String((e as { message?: string })?.message ?? e).split('\n')[0]!.slice(0, 240);
export const isUserRejection = (e: unknown): boolean => (e as { code?: number })?.code === 4001 || /user rejected|denied|declined/i.test(errText(e));

async function assertChain(rpc: Rpc, chainId: number): Promise<void> {
  const live = Number(big(await q(rpc, 'eth_chainId')));
  if (live !== chainId) throw new StopError(`Your wallet switched to chain ${live}; this step is for chain ${chainId}. Nothing was sent.`);
}

/** Asks the wallet to sign and send exactly this step. Returns the transaction hash. */
export async function sendStep(rpc: Rpc, plan: DeployPlan, s: PlanStep, gasLimit: bigint): Promise<Hex> {
  // Re-read the wallet's chain right before the prompt and bind chainId in the request: the same deployer signs plans
  // on 4663 and on Ethereum, and a step signed on the wrong chain burns that chain's nonce (audit 2026-12-18, L3).
  await assertChain(rpc, plan.chainId);
  // Never a second transaction for a step: if the account's count (pending included) has moved past this step's
  // number, something already used it. A wallet would otherwise sign the same call again with the next number.
  const pending = await q<string>(rpc, 'eth_getTransactionCount', [plan.deployer, 'pending']).catch(() => null);
  if (pending !== null && Number(big(pending)) !== s.nonce) {
    throw new StopError(`Step ${s.index + 1}: the account's transaction count is ${Number(big(pending))} (pending included), this step must use ${s.nonce}. A transaction was already sent for it, or something else was sent from this account. Nothing was sent.`);
  }
  const h = await q<string>(rpc, 'eth_sendTransaction', [{ ...txRequest(plan, s), chainId: numberToHex(plan.chainId), gas: numberToHex(gasLimit) }]);
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new StopError(`The wallet returned "${String(h).slice(0, 80)}" instead of a transaction hash.`);
  return h as Hex;
}

interface Receipt {
  status: string;
  blockNumber: string;
  contractAddress: string | null;
  from: string;
  to: string | null;
}
interface Tx {
  from: string;
  to: string | null;
  nonce: string;
  input: string;
  value: string;
}

export async function waitReceipt(rpc: Rpc, hash: string, opts: { intervalMs?: number; signal?: AbortSignal } = {}): Promise<Receipt> {
  for (;;) {
    if (opts.signal?.aborted) throw new Error('aborted');
    const r = await q<Receipt | null>(rpc, 'eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r && r.blockNumber) return r;
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 1500));
  }
}

/** Reads the mined transaction back and compares it with the plan. Throws StopError on any difference. */
export async function confirmStep(rpc: Rpc, plan: DeployPlan, s: PlanStep, hash: string, receipt: Receipt): Promise<{ block: number; contractAddress: string | null }> {
  const n = s.index + 1;
  const tx = await q<Tx | null>(rpc, 'eth_getTransactionByHash', [hash]);
  if (!tx) throw new StopError(`Step ${n}: the transaction ${hash} cannot be read back from the chain.`);
  const diffs: string[] = [];
  if (!sameAddress(tx.from, plan.deployer)) diffs.push(`sender ${tx.from}, plan ${plan.deployer}`);
  if (Number(big(tx.nonce)) !== s.nonce) diffs.push(`nonce ${Number(big(tx.nonce))}, plan ${s.nonce}`);
  if ((tx.to ?? null) === null ? s.to !== null : !sameAddress(tx.to, s.to)) diffs.push(`recipient ${tx.to ?? 'none (creation)'}, plan ${s.to ?? 'none (creation)'}`);
  if (tx.input.toLowerCase() !== s.data.toLowerCase()) diffs.push(`data differs from the plan (${(tx.input.length - 2) / 2} bytes sent, ${(s.data.length - 2) / 2} planned)`);
  if (big(tx.value) !== BigInt(s.value)) diffs.push(`value ${big(tx.value)} wei, plan ${BigInt(s.value)} wei`);
  if (diffs.length) throw new StopError(`Step ${n}: the wallet sent a different transaction than the plan: ${diffs.join('; ')}. Stop and check your wallet.`);
  if (receipt.status !== '0x1' && (await poolCreatedByOthers(rpc, s))) {
    // RT3-P-01: reverted with DuplicatePool because the identical pool already exists at the planned address.
    return { block: Number(big(receipt.blockNumber)), contractAddress: null };
  }
  if (receipt.status !== '0x1') {
    throw new StopError(`Step ${n} failed on chain (reverted) in block ${Number(big(receipt.blockNumber))}. Your transaction count moved on, so the rest of this plan no longer matches. Do not continue: generate a new plan.`);
  }
  if (s.kind === 'create') {
    // Some RPCs (Base preconfirmation receipts through a wallet) leave contractAddress empty. The sender and nonce were
    // checked above, so the created address is the planned one; the code check below proves the contract is there.
    if (receipt.contractAddress != null && !sameAddress(receipt.contractAddress, s.expectedAddress)) throw new StopError(`Step ${n}: contract created at ${receipt.contractAddress}, the plan predicted ${s.expectedAddress}.`);
    await checkCodeAt(rpc, s.expectedAddress!, s.runtimeCode!, `Step ${n} (${s.contractName ?? 'contract'})`);
  }
  for (const ac of s.additionalContracts) await checkCodeAt(rpc, ac.address, ac.runtimeCode, `Step ${n}, ${ac.contractName ?? 'contract'} created inside it`);
  return { block: Number(big(receipt.blockNumber)), contractAddress: receipt.contractAddress ?? (s.kind === 'create' ? (s.expectedAddress ?? null) : null) };
}

async function checkCodeAt(rpc: Rpc, address: string, expected: NonNullable<PlanStep['runtimeCode']>, what: string): Promise<void> {
  const code = await q<Hex>(rpc, 'eth_getCode', [address, 'latest']);
  const c = checkRuntimeCode(code, expected);
  if (!c.ok) throw new StopError(`${what} at ${address}: ${c.reason}. The deployed code is not what the plan was made from.`);
}

/**
 * Resume after a reload in the middle of a wallet prompt: if the on-chain count moved by exactly one and this step is
 * a creation whose predicted address now holds the expected code, it was sent: mark it done (no hash known).
 */
export async function recoverSigning(rpc: Rpc, plan: DeployPlan, s: PlanStep, nonceLatest: number): Promise<'not_sent' | 'recovered' | 'unknown'> {
  if (nonceLatest === s.nonce) return 'not_sent';
  if (nonceLatest !== s.nonce + 1 || s.kind !== 'create') return 'unknown';
  const code = await q<Hex>(rpc, 'eth_getCode', [s.expectedAddress, 'latest']);
  return checkRuntimeCode(code, s.runtimeCode!).ok ? 'recovered' : 'unknown';
}

// ------------------------------------------------------------------------------------------------ finality

export type Finality = 'included' | 'safe' | 'finalized';

/** Arbitrum chains answer the `safe` / `finalized` block tags (batch posted / parent-chain final). */
export async function finalityOf(rpc: Rpc, block: number): Promise<Finality> {
  const tag = async (t: string) => {
    const b = await q<{ number: string } | null>(rpc, 'eth_getBlockByNumber', [t, false]).catch(() => null);
    return b ? Number(big(b.number)) : -1;
  };
  if ((await tag('finalized')) >= block) return 'finalized';
  if ((await tag('safe')) >= block) return 'safe';
  return 'included';
}

// ------------------------------------------------------------------------------------------------ verification

export type ReadResult = { read: VerificationRead; status: 'pass' | 'fail' | 'changed' | 'dynamic'; got: { ok: boolean; output: string } };
export interface CheckResult {
  label: string;
  status: 'pass' | 'fail' | 'warn';
  results: ReadResult[];
}

async function ethCall(rpc: Rpc, r: VerificationRead): Promise<{ ok: boolean; output: string }> {
  try {
    const out = await q<string>(rpc, 'eth_call', [{ ...(r.from ? { from: r.from } : {}), to: r.to, data: r.data }, 'latest']);
    return { ok: true, output: (out ?? '0x').toLowerCase() };
  } catch {
    return { ok: false, output: '0x' };
  }
}

/**
 * Replays the verification script's reads on the live chain. Reads of contracts created by the plan must return
 * exactly what they returned on the fork (fail otherwise); reads of pre-existing contracts that changed since are
 * flagged `changed` (a warning to look at); reads that depend on the deployment time are shown, not compared.
 */
export async function runVerification(rpc: Rpc, phase: PlanPhase, onProgress?: (done: number, total: number) => void): Promise<CheckResult[]> {
  const checks = phase.verification?.checks ?? [];
  const total = checks.reduce((n, c) => n + c.reads.length, 0);
  let done = 0;
  const out: CheckResult[] = [];
  for (const c of checks) {
    const results: ReadResult[] = [];
    for (const r of c.reads) {
      const got = await ethCall(rpc, r);
      const same = got.ok === r.expectOk && (!r.expectOk || got.output === r.expectOutput.toLowerCase());
      results.push({ read: r, got, status: same ? 'pass' : r.dynamic ? (got.ok === r.expectOk ? 'dynamic' : 'fail') : r.target === 'external' ? 'changed' : 'fail' });
      onProgress?.(++done, total);
    }
    out.push({ label: c.label, results, status: results.some((x) => x.status === 'fail') || /^FAIL /.test(c.label) ? 'fail' : results.some((x) => x.status === 'changed') ? 'warn' : 'pass' });
  }
  return out;
}

/** Code checks for every contract the phase created (in addition to the per-step checks done at signing time). */
export async function verifyPhaseCode(rpc: Rpc, phase: PlanPhase): Promise<{ address: string; name: string; ok: boolean; reason?: string }[]> {
  const out: { address: string; name: string; ok: boolean; reason?: string }[] = [];
  for (const s of phase.steps) {
    const entries = [...(s.kind === 'create' ? [{ address: s.expectedAddress!, name: s.contractName ?? 'raw bytecode', rc: s.runtimeCode! }] : []), ...s.additionalContracts.map((a) => ({ address: a.address, name: a.contractName ?? 'contract', rc: a.runtimeCode }))];
    for (const e of entries) {
      const code = await q<Hex>(rpc, 'eth_getCode', [e.address, 'latest']);
      const c = checkRuntimeCode(code, e.rc);
      out.push(c.ok ? { address: e.address, name: e.name, ok: true } : { address: e.address, name: e.name, ok: false, reason: c.reason });
    }
  }
  return out;
}

/**
 * Test-only markers of a plan (RT-WEB-03). Both sources are inside the fingerprint: the `warnings` and, since
 * 2026-12-15, `generation.forkAdjustments` (computePlanHash), so dropping either one breaks planHash.
 * RT3-D-04: the add-on generators write "PREVIEW ONLY" / "PREVIEW plan" (privacy verifiers from a ceremony dry run,
 * xchain against a simulated core): those are markers too.
 */
export const TEST_ONLY_MARKER = /TEST[\s_-]?ONLY|PREVIEW[\s_-]?(ONLY|PLAN)/i;

export function testOnlyMarkers(plan: Pick<DeployPlan, 'warnings' | 'generation'>): string[] {
  const adj = plan.generation.forkAdjustments;
  const fromGeneration = Array.isArray(adj) ? adj.filter((a): a is string => typeof a === 'string' && TEST_ONLY_MARKER.test(a)) : [];
  const fromWarnings = plan.warnings.filter((w) => TEST_ONLY_MARKER.test(w));
  return [...new Set([...fromWarnings, ...fromGeneration])];
}

// ------------------------------------------------------------------------------------------------ call arguments

export interface AbiParamLike {
  type: string;
  name?: string | undefined;
  components?: readonly AbiParamLike[] | undefined;
}

/**
 * One decoded call argument as text, recursively (RT3-D-06). Struct parameters (the privacy add-on's
 * createPool((asset, vettingFeeBps, feeSink, aspPostman, minDeposit))) used to print as "[object Object]", so the
 * founder could not see the pools' immutable ASP postman or fee sink before signing. Addresses get their plan label.
 */
export function formatStepArg(v: unknown, p: AbiParamLike | undefined, plan: Pick<DeployPlan, 'labels' | 'deployer'>): string {
  const t = p?.type ?? '';
  const arr = t.match(/^(.*)\[(\d*)\]$/);
  if (arr && Array.isArray(v)) return `[${v.map((x) => formatStepArg(x, { ...p!, type: arr[1]! }, plan)).join(', ')}]`;
  if (t === 'tuple' && v !== null && typeof v === 'object') {
    const comps = p?.components ?? [];
    const parts = Array.isArray(v)
      ? v.map((x, i) => `${comps[i]?.name ? `${comps[i]!.name}=` : ''}${formatStepArg(x, comps[i], plan)}`)
      : comps.map((c, i) => `${c.name ?? i}=${formatStepArg((v as Record<string, unknown>)[c.name ?? String(i)], c, plan)}`);
    return `(${parts.join(', ')})`;
  }
  const s = typeof v === 'bigint' ? v.toString() : String(v);
  if (t === 'address' && /^0x[0-9a-fA-F]{40}$/.test(s)) {
    const label = addressLabel(s, plan);
    if (!label || label.toLowerCase() === s.toLowerCase()) return s;
    // Display labels (deployPlanLabels.displayLabels) already carry the raw address.
    return label.toLowerCase().includes(s.toLowerCase()) ? label : `${s} [${label}]`;
  }
  if (t === 'bytes32') {
    const label = plan.labels.bytes32[s.toLowerCase()];
    return label ? `${s} [${label}]` : s;
  }
  return s;
}

// ------------------------------------------------------------------------------------------------ add-on files, role follow-ups

/** Name of the deployments file this plan's result is saved as (an add-on never overwrites omega.json). */
export { deploymentsFileName } from '@omega/chain';

/**
 * A follow-up call that a ROLE must send (e.g. acceptAdmin on the privacy pool registry), when that role is a plain
 * wallet account connected here rather than a Safe: checked with eth_estimateGas first (a refusal sends nothing), then
 * sent from the role's own wallet with exactly the plan's recipient, data and value. Returns the transaction hash.
 */
export async function sendRoleAction(rpc: Rpc, plan: Pick<DeployPlan, 'chainId'>, a: { safe: string; to: string; data: string; value: string }): Promise<Hex> {
  const chainId = Number(big(await q(rpc, 'eth_chainId')));
  if (chainId !== plan.chainId) throw new StopError(`Your wallet is on chain ${chainId}; this action is for chain ${plan.chainId}.`);
  const accounts = await q<string[]>(rpc, 'eth_accounts');
  if (!accounts.some((x) => sameAddress(x, a.safe))) throw new StopError(`Connect the account ${a.safe} to send this.`);
  const code = await q<string>(rpc, 'eth_getCode', [a.safe, 'latest']);
  if (code && code !== '0x' && !/^0xef0100/i.test(code)) throw new StopError(`${a.safe} is a contract (a Safe): use the batch file in its Transaction Builder.`);
  const req = { from: a.safe, to: a.to, data: a.data, value: numberToHex(BigInt(a.value || '0')) };
  let est: bigint;
  try {
    est = big(await q(rpc, 'eth_estimateGas', [req]));
  } catch (e) {
    throw new StopError(`The chain would refuse this now, so nothing was sent: ${errText(e)}`);
  }
  await assertChain(rpc, plan.chainId);
  const h = await q<string>(rpc, 'eth_sendTransaction', [{ ...req, chainId: numberToHex(plan.chainId), gas: numberToHex((est * (100n + GAS_MARGIN_PCT)) / 100n) }]);
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new StopError(`The wallet returned "${String(h).slice(0, 80)}" instead of a transaction hash.`);
  return h as Hex;
}
