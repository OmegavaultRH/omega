/**
 * Persisted transaction jobs (non-sensitive fields only) driven by the @omega/domain lifecycle reducer.
 *
 * - Jobs are serialized with the strict JobSchema (unknown/sensitive fields are rejected on rehydrate).
 * - Wallet chain/account changes invalidate every pre-submission job: it returns to `validating` and must be
 *   re-quoted and re-reviewed (or is cancelled when no account remains). Nothing is retried automatically.
 * - A job found in `authorizing` after a reload means the wallet prompt may or may not have been answered. It is
 *   flagged `interrupted`; Omega never re-sends it. The user checks their wallet/explorer and closes it.
 */
import { z } from 'zod';
import {
  createJob,
  deserializeJob,
  materialDigest,
  newIdempotencyKey,
  prepareUserRetry,
  serializeJob,
  transition,
  TERMINAL_STATES,
  POST_SUBMISSION_STATES,
  type Job,
  type JobKind,
  type Material,
  type TransitionResult,
  type TxEvent,
} from '@omega/domain';
import { createStore, type Store } from '../lib/store.ts';
import { kv, NS, type KV } from '../lib/persist.ts';

export const JobMetaSchema = z
  .object({
    title: z.string().max(140),
    /** Route to reopen the flow (e.g. "/swap"). */
    route: z.string().max(200),
    /** Plain one-line summary; amounts formatted, addresses as given (redacted on display). */
    summary: z.string().max(300).optional(),
    /** Why the job ended without the user deciding (session change, interruption). */
    endedReason: z.string().max(200).optional(),
    interrupted: z.boolean().optional(),
    /** User acknowledged a live (mainnet) transaction before signing. */
    liveAck: z.boolean().optional(),
    /** Earliest L1 claim time for canonical withdrawals (unix seconds as decimal string). */
    claimAfter: z.string().regex(/^\d+$/).optional(),
    /** Demo/local devnet label shown on every receipt. */
    environment: z.enum(['mainnet', 'testnet', 'local']).optional(),
    /** Tokens the job moves (for their pictures in Activity). Identity is the address; the symbol is display text. */
    tokens: z
      .array(z.object({ chainId: z.number().int().positive(), address: z.union([z.literal('native'), z.string().regex(/^0x[0-9a-fA-F]{40}$/)]), symbol: z.string().max(32) }).strict())
      .max(3)
      .optional(),
  })
  .strict();
export type JobMeta = z.infer<typeof JobMetaSchema>;

export interface StoredJob {
  job: Job;
  meta: JobMeta;
}

const STORAGE_KEY = 'jobs';
const MAX_JOBS = 200;
const DRAFT_TTL_MS = 24 * 3600_000;

export interface JobStore {
  store: Store<readonly StoredJob[]>;
  list(): readonly StoredJob[];
  get(id: string): StoredJob | undefined;
  create(input: { kind: JobKind; material: Material; meta: JobMeta; now?: number }): StoredJob;
  dispatch(id: string, event: TxEvent, now?: number): TransitionResult;
  patchMeta(id: string, patch: Partial<JobMeta>): void;
  retry(id: string, now?: number): StoredJob;
  remove(id: string): void;
  /** Wallet session changed (chain/account/disconnect). Returns ids that were invalidated. */
  onSessionChange(next: { account: `0x${string}` | null; chainId: number | null }, reason: string, now?: number): string[];
  /** Rehydration report: how many stored records were rejected by the schema. */
  restoreReport: { restored: number; rejected: number; interrupted: number };
}

function newId(): string {
  return `job_${newIdempotencyKey().slice(0, 20)}`;
}

export function createJobStore(storage: KV = kv(), now: () => number = Date.now): JobStore {
  const report = { restored: 0, rejected: 0, interrupted: 0 };
  const initial: StoredJob[] = [];
  try {
    const raw = storage.getItem(NS + STORAGE_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) {
      for (const rec of arr) {
        try {
          const r = rec as { job: string; meta: unknown };
          const job = deserializeJob(r.job);
          const meta = JobMetaSchema.parse(r.meta);
          // Abandoned drafts expire; anything that may have moved funds is kept.
          if (!POST_SUBMISSION_STATES.has(job.state) && !TERMINAL_STATES.has(job.state) && now() - job.updatedAt > DRAFT_TTL_MS && job.state !== 'authorizing') continue;
          if (job.state === 'authorizing') {
            meta.interrupted = true;
            report.interrupted++;
          }
          initial.push({ job, meta });
          report.restored++;
        } catch {
          report.rejected++;
        }
      }
    }
  } catch {
    report.rejected++;
  }

  const store = createStore<readonly StoredJob[]>(initial);
  const persist = () => {
    try {
      const data = store.get().slice(0, MAX_JOBS).map((s) => ({ job: serializeJob(s.job), meta: s.meta }));
      storage.setItem(NS + STORAGE_KEY, JSON.stringify(data));
    } catch {
      /* quota: keep in memory */
    }
  };
  store.subscribe(persist);

  const replace = (id: string, f: (s: StoredJob) => StoredJob) => store.set((all) => all.map((s) => (s.job.id === id ? f(s) : s)));

  const api: JobStore = {
    store,
    restoreReport: report,
    list: () => store.get(),
    get: (id) => store.get().find((s) => s.job.id === id),
    create({ kind, material, meta, now: t }) {
      const job = createJob({ id: newId(), idempotencyKey: newIdempotencyKey(), kind, material, now: t ?? now() });
      const rec = { job, meta: JobMetaSchema.parse(meta) };
      store.set((all) => [rec, ...all].slice(0, MAX_JOBS));
      return rec;
    },
    dispatch(id, event, t) {
      const cur = api.get(id);
      if (!cur) throw new Error(`unknown job ${id}`);
      const res = transition(cur.job, event, t ?? now());
      if (res.ok && res.job !== cur.job) replace(id, (s) => ({ ...s, job: res.job }));
      return res;
    },
    patchMeta(id, patch) {
      replace(id, (s) => ({ ...s, meta: JobMetaSchema.parse({ ...s.meta, ...patch }) }));
    },
    retry(id, t) {
      const cur = api.get(id);
      if (!cur) throw new Error(`unknown job ${id}`);
      const job = prepareUserRetry(cur.job, { id: newId(), idempotencyKey: newIdempotencyKey(), now: t ?? now(), userInitiated: true });
      const rec = { job, meta: { ...cur.meta, endedReason: undefined, interrupted: undefined } };
      store.set((all) => [rec, ...all].slice(0, MAX_JOBS));
      return rec;
    },
    remove(id) {
      const cur = api.get(id);
      if (cur && POST_SUBMISSION_STATES.has(cur.job.state) && !TERMINAL_STATES.has(cur.job.state)) {
        throw new Error('a submitted transaction that is not final cannot be removed');
      }
      store.set((all) => all.filter((s) => s.job.id !== id));
    },
    onSessionChange(next, reason, t) {
      const ts = t ?? now();
      const touched: string[] = [];
      for (const s of store.get()) {
        const st = s.job.state;
        if (TERMINAL_STATES.has(st) || POST_SUBMISSION_STATES.has(st)) continue;
        let res: TransitionResult | undefined;
        if (st === 'authorizing') {
          res = transition(s.job, { type: 'VALIDATION_FAILED', code: 'session_changed', message: `Wallet ${reason} while waiting for approval. Nothing was sent by Omega.` }, ts);
        } else if (next.account) {
          const material: Material = { ...s.job.material, from: next.account };
          // Same material digest (e.g. a re-announce) means nothing to invalidate.
          if (materialDigest(material) === materialDigest(s.job.material) && next.chainId === s.job.material.chainId) continue;
          res = transition(s.job, { type: 'MATERIAL_CHANGED', material }, ts);
          if (res.ok && res.job.state === s.job.state && st !== 'draft') {
            // Material identical but chain changed: force re-validation via a no-op digest change is not
            // possible, so cancel instead (the user starts again on the right chain).
            res = transition(s.job, { type: 'CANCEL' }, ts);
          }
        } else {
          res = transition(s.job, { type: 'CANCEL' }, ts);
        }
        if (res?.ok) {
          const job = res.job;
          replace(s.job.id, (x) => ({ job, meta: { ...x.meta, endedReason: `Wallet ${reason}: review required again.` } }));
          touched.push(s.job.id);
        }
      }
      return touched;
    },
  };
  return api;
}

let singleton: JobStore | undefined;
export function jobs(): JobStore {
  singleton ??= createJobStore();
  return singleton;
}

export function isOpen(j: Job): boolean {
  return !TERMINAL_STATES.has(j.state);
}

/** Sent and still waiting for the network. A transaction mined with success (`confirming`) is done for the user: it
 *  only waits for Ethereum settlement, which changes nothing they can act on. */
export function isPending(j: Job): boolean {
  return POST_SUBMISSION_STATES.has(j.state) && !TERMINAL_STATES.has(j.state) && j.state !== 'confirming';
}

/** Mined with success (`confirming`) or settled (`finalized`). */
export function isConfirmed(j: Job): boolean {
  return j.state === 'confirming' || j.state === 'finalized';
}
