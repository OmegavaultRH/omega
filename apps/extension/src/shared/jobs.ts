/**
 * Persisted transaction jobs on top of the pure @omega/domain lifecycle reducer.
 *
 * Signing never happens here. A job reaches `authorizing` only after the user confirmed the exact reviewed
 * material; the extension then hands the job to the Omega web app (where an injected EIP-6963 wallet lives) with a
 * single-use token. The web app reports the transaction hash once. Guarantees, all enforced in this module:
 *   1. `jobs.create` is idempotent per idempotency key: re-sending after a popup close returns the same job.
 *   2. A handoff token can be fetched ONCE while the job is `authorizing` (a second tab is refused); pressing
 *      Authorize again after a fetch mints a new token and retires the old one to report/reject only. Once a hash
 *      is reported the job is `submitted` and every token is dead, so the web app has nothing left to sign.
 *   3. Reporting the same hash again is a no-op; a different hash is refused (`conflict`).
 *   3b. A hash report is bound to a token that FETCHED the transaction (only that tab can have a wallet prompt) and is
 *      refused once that token is past its expiry plus HANDOFF_REPORT_GRACE_MS. A leaked token that never fetched, or
 *      one that expired long ago, cannot mark the job submitted with a fake hash.
 *   4. Polling only reads chain state (eth_getTransactionReceipt / finalized tag). Nothing retries automatically.
 */
import { createJob, materialDigest, transition, type Job, type Material, type TxEvent, POST_SUBMISSION_STATES, TERMINAL_STATES } from '@omega/domain';
import { randomBytes } from '@omega/crypto';
import { keccak256, type Hex } from 'viem';
import { HANDOFF_REPORT_GRACE_MS, HANDOFF_TTL_MS } from './constants.ts';
import { MessageError } from './messages.ts';
import { JobsSchema, KEYS, type JobsState, type TypedStore } from './store.ts';
import { isNextChain } from './baseNetwork.ts';

export type FinalityProbe = (chainId: number, hash: `0x${string}`) => Promise<{ status: 'pending' | 'soft' | 'safe' | 'finalized' | 'not_found'; blockNumber?: bigint; reverted?: boolean }>;

const hexId = (n: number) => Array.from(randomBytes(n), (b) => b.toString(16).padStart(2, '0')).join('');

export interface CreateJobInput {
  kind: 'swap' | 'approve' | 'revoke' | 'transfer' | 'bridge' | 'bridge_claim' | 'bridge_redeem' | 'hoodlock_lock' | 'hoodlock_extend' | 'hoodlock_withdraw' | 'vault_deposit' | 'vault_withdraw' | 'vault_action' | 'privacy_deposit' | 'privacy_withdraw' | 'agent_wallet';
  idempotencyKey: string;
  material: Material;
  tx: { to: string; data: string; value: string; chainId: number };
  quote?: { quoteId: string; expiresAt: number; providerId?: string };
  summary: string;
  /** Printed review fields (strings only), so the review reads the same after the popup re-opens. */
  display?: Record<string, string>;
}

export class JobStore {
  constructor(private readonly local: TypedStore, private readonly now: () => number) {}

  async all(): Promise<JobsState> {
    return this.local.readOr(KEYS.jobs, JobsSchema);
  }

  async list(): Promise<{ job: Job; summary: string; display?: Record<string, string>; handoff?: { expiresAt: number; fetched: boolean } }[]> {
    const s = await this.all();
    return Object.values(s.jobs)
      .filter((j) => !s.dismissed.includes(j.id))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((job) => {
        const h = s.handoffs[job.id];
        const p = s.payloads[job.id];
        return { job, summary: p?.summary ?? job.kind, ...(p?.display ? { display: p.display } : {}), ...(h ? { handoff: { expiresAt: h.expiresAt, fetched: h.fetchedAt !== undefined } } : {}) };
      });
  }

  async get(jobId: string): Promise<Job> {
    const j = (await this.all()).jobs[jobId];
    if (!j) throw new MessageError('not_found', 'job not found');
    return j;
  }

  async create(input: CreateJobInput): Promise<{ job: Job; created: boolean }> {
    const calldataHash = keccak256(input.tx.data as Hex);
    if (input.material.calldataHash && input.material.calldataHash.toLowerCase() !== calldataHash) throw new MessageError('invalid_payload', 'calldata hash does not match the transaction');
    if (input.tx.chainId !== input.material.chainId) throw new MessageError('invalid_payload', 'chain mismatch between material and transaction');
    if (input.tx.to.toLowerCase() !== input.material.to.toLowerCase()) throw new MessageError('invalid_payload', 'target mismatch between material and transaction');
    // The wallet receives `tx`, the review shows `material`: native value must agree (red team EXT-07).
    if (BigInt(input.tx.value) !== BigInt(input.material.valueRaw ?? '0')) throw new MessageError('invalid_payload', 'native value mismatch between material and transaction');
    return this.local.update<typeof JobsSchema, { job: Job; created: boolean }>(KEYS.jobs, JobsSchema, (s) => {
      const existing = s.byIdempotency[input.idempotencyKey];
      if (existing && s.jobs[existing]) return { next: s, result: { job: s.jobs[existing]!, created: false } };
      const t = this.now();
      let job = createJob({ id: `job_${hexId(8)}`, idempotencyKey: input.idempotencyKey, kind: input.kind, material: { ...input.material, calldataHash }, now: t });
      job = must(transition(job, { type: 'START_VALIDATION' }, t));
      if (input.quote) job = must(transition(job, { type: 'QUOTE_RECEIVED', ...input.quote }, t));
      else job = must(transition(job, { type: 'SIMULATED', block: 0n }, t));
      return {
        next: compactJobs({
          ...s,
          jobs: { ...s.jobs, [job.id]: job },
          payloads: { ...s.payloads, [job.id]: { ...input.tx, summary: input.summary, ...(input.display ? { display: input.display } : {}) } },
          byIdempotency: { ...s.byIdempotency, [input.idempotencyKey]: job.id },
        }),
        result: { job, created: true },
      };
    });
  }

  /** UI-originated events only (OPEN_REVIEW, USER_CONFIRMED, USER_REJECTED, CANCEL). */
  async event(jobId: string, ev: Extract<TxEvent, { type: 'OPEN_REVIEW' | 'USER_CONFIRMED' | 'USER_REJECTED' | 'CANCEL' }>): Promise<Job> {
    return this.local.update(KEYS.jobs, JobsSchema, (s) => {
      const job = s.jobs[jobId];
      if (!job) throw new MessageError('not_found', 'job not found');
      if (ev.type === 'USER_CONFIRMED' && job.state === 'authorizing') return { next: s, result: job }; // replayed confirm
      const r = transition(job, ev, this.now());
      if (!r.ok) throw new MessageError(r.code === 'quote_expired' ? 'expired' : 'conflict', r.message);
      const handoffs = { ...s.handoffs };
      if (r.job.state !== 'authorizing') delete handoffs[jobId];
      return { next: { ...s, jobs: { ...s.jobs, [jobId]: r.job }, handoffs }, result: r.job };
    });
  }

  /**
   * Create (or return the live) single-use handoff token for a confirmed job. `baseChains` lists the Base chain when this
   * build offers Base jobs (baseJobChains): the website's handoff page signs on Robinhood Chain, its parent chain and
   * Base; a Base job in a build that does not offer Base is refused.
   */
  async handoff(jobId: string, baseChains: readonly number[] = []): Promise<{ token: string; expiresAt: number }> {
    return this.local.update(KEYS.jobs, JobsSchema, (s) => {
      const job = s.jobs[jobId];
      if (!job) throw new MessageError('not_found', 'job not found');
      if (job.state !== 'authorizing') throw new MessageError('conflict', job.txHash ? 'already submitted; nothing to sign' : 'confirm the review first');
      if (job.material.chainId === 8453 && !baseChains.includes(8453)) throw new MessageError('unavailable', 'Base is not offered in this build of the extension');
      // The next networks (Arbitrum One, OP Mainnet, Ethereum): the same rule. Ethereum jobs for the canonical bridge
      // (the parent chain) are not remote jobs and keep their own path.
      if (isNextChain(job.material.chainId) && job.material.chainId !== 1 && !baseChains.includes(job.material.chainId)) throw new MessageError('unavailable', 'This network is not offered in this build of the extension');
      const t = this.now();
      if (job.quote && t >= job.quote.expiresAt) throw new MessageError('expired', 'quote expired; review a fresh quote');
      const cur = s.handoffs[jobId];
      // Reuse a live token only while no tab has fetched it (double-click opens the same single link). Once fetched,
      // mint a new one: the old token can no longer fetch, but keeps report/reject so the first tab's hash still lands.
      if (cur && cur.expiresAt > t && cur.reportedAt === undefined && cur.fetchedAt === undefined) return { next: s, result: { token: cur.token, expiresAt: cur.expiresAt } };
      const retired = cur ? [...(cur.retired ?? []), cur.token].slice(-8) : [];
      const fetchedMap = { ...(cur?.retiredFetched ?? {}) };
      if (cur && cur.fetchedAt !== undefined) fetchedMap[cur.token] = { fetchedAt: cur.fetchedAt, expiresAt: cur.expiresAt };
      for (const k of Object.keys(fetchedMap)) if (!retired.includes(k)) delete fetchedMap[k];
      const h = { token: hexId(16), createdAt: t, expiresAt: Math.min(t + HANDOFF_TTL_MS, job.quote?.expiresAt ?? Number.MAX_SAFE_INTEGER), ...(retired.length ? { retired } : {}), ...(Object.keys(fetchedMap).length ? { retiredFetched: fetchedMap } : {}) };
      return { next: { ...s, handoffs: { ...s.handoffs, [jobId]: h } }, result: { token: h.token, expiresAt: h.expiresAt } };
    });
  }

  private checkToken(s: JobsState, jobId: string, token: string, allowRetired = false) {
    const job = s.jobs[jobId];
    const h = s.handoffs[jobId];
    if (!job || !h) throw new MessageError('not_found', 'unknown handoff');
    const eq = (a: string) => {
      // constant-time-ish compare of equal-length hex strings
      let diff = a.length ^ token.length;
      for (let i = 0; i < Math.min(a.length, token.length); i++) diff |= a.charCodeAt(i) ^ token.charCodeAt(i);
      return diff === 0;
    };
    const current = eq(h.token);
    const retiredToken = allowRetired ? (h.retired ?? []).find(eq) : undefined;
    if (!current && !retiredToken) throw new MessageError('forbidden_sender', 'bad handoff token');
    // What this particular token did: when its tab fetched the transaction, and when it expired.
    const use = current ? (h.fetchedAt !== undefined ? { fetchedAt: h.fetchedAt, expiresAt: h.expiresAt } : undefined) : h.retiredFetched?.[retiredToken!];
    return { job, h, use };
  }

  /** Web app reads the exact transaction to pass to the wallet. Refused once submitted or expired. */
  async handoffGet(jobId: string, token: string): Promise<{ jobId: string; tx: { to: string; data: string; value: string; chainId: number }; summary: string; from: string; expiresAt: number; reviewedDigest: string }> {
    return this.local.update(KEYS.jobs, JobsSchema, (s) => {
      const { job, h } = this.checkToken(s, jobId, token);
      if (POST_SUBMISSION_STATES.has(job.state)) throw new MessageError('conflict', 'already submitted; do not sign again');
      if (job.state !== 'authorizing') throw new MessageError('conflict', 'job is not awaiting a signature');
      if (this.now() >= h.expiresAt) throw new MessageError('expired', 'handoff expired; review again in Omega');
      // Single fetch: a second tab (link opened twice, restored tab, copied URL) must not get a transaction to sign.
      if (h.fetchedAt !== undefined) throw new MessageError('conflict', 'this handoff link was already opened in another tab; use that tab or press Authorize again');
      const p = s.payloads[jobId]!;
      return {
        next: { ...s, handoffs: { ...s.handoffs, [jobId]: { ...h, fetchedAt: this.now() } } },
        result: { jobId, tx: { to: p.to, data: p.data, value: p.value, chainId: p.chainId }, summary: p.summary, from: job.material.from, expiresAt: h.expiresAt, reviewedDigest: job.reviewedDigest ?? '' },
      };
    });
  }

  async handoffReport(jobId: string, token: string, txHash: `0x${string}`, chainId: number): Promise<{ job: Job; duplicate: boolean }> {
    return this.local.update<typeof JobsSchema, { job: Job; duplicate: boolean }>(KEYS.jobs, JobsSchema, (s) => {
      const { job, h, use } = this.checkToken(s, jobId, token, true);
      if (job.txHash) {
        if (job.txHash.toLowerCase() === txHash.toLowerCase()) return { next: s, result: { job, duplicate: true } };
        throw new MessageError('conflict', 'a different transaction was already reported for this job');
      }
      // Bind the report to a token whose tab actually received the transaction, and bound it in time.
      if (!use) throw new MessageError('forbidden_sender', 'this handoff link never received the transaction, so it cannot report a hash');
      if (this.now() >= use.expiresAt + HANDOFF_REPORT_GRACE_MS) throw new MessageError('expired', 'handoff expired; if your wallet did send it, Omega will not track it from this link. Check your wallet or the explorer.');
      if (chainId !== job.material.chainId) throw new MessageError('invalid_payload', 'reported chain does not match the job');
      const r = transition(job, job.flow === 'bridge' ? { type: 'SOURCE_SUBMITTED', txHash } : { type: 'SUBMITTED', txHash }, this.now());
      if (!r.ok) throw new MessageError('conflict', r.message);
      return { next: { ...s, jobs: { ...s.jobs, [jobId]: r.job }, handoffs: { ...s.handoffs, [jobId]: { ...h, reportedAt: this.now() } } }, result: { job: r.job, duplicate: false } };
    });
  }

  async handoffReject(jobId: string, token: string): Promise<Job> {
    return this.local.update(KEYS.jobs, JobsSchema, (s) => {
      const { job } = this.checkToken(s, jobId, token, true);
      if (job.state !== 'authorizing') return { next: s, result: job };
      const r = transition(job, { type: 'USER_REJECTED' }, this.now());
      if (!r.ok) throw new MessageError('conflict', r.message);
      const handoffs = { ...s.handoffs };
      delete handoffs[jobId];
      return { next: { ...s, jobs: { ...s.jobs, [jobId]: r.job }, handoffs }, result: r.job };
    });
  }

  async dismiss(jobId: string): Promise<void> {
    await this.local.update(KEYS.jobs, JobsSchema, (s) => {
      const job = s.jobs[jobId];
      if (!job) throw new MessageError('not_found', 'job not found');
      if (!TERMINAL_STATES.has(job.state)) throw new MessageError('conflict', 'only finished jobs can be hidden');
      return { next: { ...s, dismissed: [...new Set([...s.dismissed, jobId])] }, result: undefined };
    });
  }

  pending(s: JobsState): Job[] {
    return Object.values(s.jobs).filter((j) => (j.state === 'submitted' || j.state === 'confirming' || j.state === 'source_submitted') && j.txHash);
  }

  /** Read-only finality poll for every submitted job. Returns the number of jobs still pending. */
  async poll(probe: FinalityProbe): Promise<number> {
    const s = await this.all();
    const pending = this.pending(s);
    for (const j of pending) {
      let res: Awaited<ReturnType<FinalityProbe>>;
      try {
        res = await probe(j.material.chainId, j.txHash as `0x${string}`);
      } catch {
        res = { status: 'pending' };
      }
      await this.local.update(KEYS.jobs, JobsSchema, (cur) => {
        let job = cur.jobs[j.id];
        if (!job || job.txHash !== j.txHash) return { next: cur, result: undefined };
        const t = this.now();
        const apply = (ev: TxEvent) => {
          const r = transition(job!, ev, t);
          if (r.ok) job = r.job;
        };
        if (res.reverted) apply({ type: 'REVERTED', message: 'transaction reverted on chain' });
        else if (job.flow === 'bridge') {
          // Source leg only. The claim (Outbox) and redeem are separate single-chain jobs built from the Bridge screen.
          if (res.status === 'finalized' && res.blockNumber !== undefined) apply({ type: 'SOURCE_FINALIZED', block: res.blockNumber });
        } else if (res.status !== 'not_found' && res.status !== 'pending') {
          if (job.state === 'submitted' && res.blockNumber !== undefined) apply({ type: 'INCLUDED', block: res.blockNumber });
          if (res.status === 'finalized' && res.blockNumber !== undefined) apply({ type: 'FINALIZED', block: res.blockNumber });
        }
        const prev = cur.pollLog[j.id];
        return { next: { ...cur, jobs: { ...cur.jobs, [j.id]: job }, pollLog: { ...cur.pollLog, [j.id]: { at: t, status: res.status, polls: (prev?.polls ?? 0) + 1 } } }, result: undefined };
      });
    }
    return this.pending(await this.all()).length;
  }

  /**
   * The built-in wallet signed and broadcast this job (`jobs.signLocal`). Same transition as `handoffReport`
   * (SUBMITTED, or SOURCE_SUBMITTED for bridge jobs), so receipt polling works unchanged. Any handoff token dies with it.
   */
  async localSubmitted(jobId: string, txHash: `0x${string}`): Promise<{ job: Job; duplicate: boolean }> {
    return this.local.update<typeof JobsSchema, { job: Job; duplicate: boolean }>(KEYS.jobs, JobsSchema, (s) => {
      const job = s.jobs[jobId];
      if (!job) throw new MessageError('not_found', 'job not found');
      if (job.txHash) {
        if (job.txHash.toLowerCase() === txHash.toLowerCase()) return { next: s, result: { job, duplicate: true } };
        throw new MessageError('conflict', 'a different transaction was already recorded for this job');
      }
      const r = transition(job, job.flow === 'bridge' ? { type: 'SOURCE_SUBMITTED', txHash } : { type: 'SUBMITTED', txHash }, this.now());
      if (!r.ok) throw new MessageError('conflict', r.message);
      const handoffs = { ...s.handoffs };
      delete handoffs[jobId];
      return { next: { ...s, jobs: { ...s.jobs, [jobId]: r.job }, handoffs }, result: { job: r.job, duplicate: false } };
    });
  }

  digestOf(job: Job): string {
    return materialDigest(job.material);
  }
}

/** Finished jobs kept for history; older finished jobs are dropped. Jobs that are not finished are never dropped. */
export const TERMINAL_JOBS_KEPT = 200;

/**
 * Bound `omega.jobs` (red team EXT-09). Without this every job, with up to 48 KiB of calldata, stayed forever; the whole
 * record is rewritten on every update and chrome.storage.local has a 10 MiB quota. Once the quota is hit no hash
 * report can be recorded. Finished jobs keep their summary but not their calldata (never read again: only
 * `authorizing` jobs hand calldata to the web app), and only the newest TERMINAL_JOBS_KEPT finished jobs are kept.
 */
export function compactJobs(s: JobsState): JobsState {
  const payloads = { ...s.payloads };
  for (const [id, j] of Object.entries(s.jobs)) {
    const p = payloads[id];
    if (p && TERMINAL_STATES.has(j.state) && p.data !== '0x') payloads[id] = { ...p, data: '0x' };
  }
  const finished = Object.values(s.jobs).filter((j) => TERMINAL_STATES.has(j.state)).sort((a, b) => b.updatedAt - a.updatedAt);
  if (finished.length <= TERMINAL_JOBS_KEPT) return { ...s, payloads };
  const drop = new Set(finished.slice(TERMINAL_JOBS_KEPT).map((j) => j.id));
  const keep = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).filter(([id]) => !drop.has(id)));
  return {
    ...s,
    jobs: keep(s.jobs),
    payloads: keep(payloads),
    handoffs: keep(s.handoffs),
    pollLog: keep(s.pollLog),
    byIdempotency: Object.fromEntries(Object.entries(s.byIdempotency).filter(([, id]) => !drop.has(id))),
    dismissed: s.dismissed.filter((id) => !drop.has(id)),
  };
}

function must(r: ReturnType<typeof transition>): Job {
  if (!r.ok) throw new MessageError('conflict', r.message);
  return r.job;
}
