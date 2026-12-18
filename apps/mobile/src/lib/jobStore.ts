/**
 * Activity persistence. Stores lifecycle Jobs from @omega/domain (schema is strict and holds only non-sensitive
 * fields: chain, addresses, asset id, amounts, hashes, timestamps, state history). Each record is re-validated on
 * load; invalid or foreign records are dropped, never "repaired". A defensive scan refuses to persist anything that
 * looks like key material. Display is redacted by default (see redaction.ts).
 */
import { JobSchema, serializeJob, type Job } from '@omega/domain';
import type { KV } from './kv';

export const JOBS_KEY = 'omega.activity.v1';
export const MAX_JOBS = 200;
const FORBIDDEN = /(secret|seed|mnemonic|passphrase|password|privateKey|private_key|note|nullifier)/i;

export class UnsafeJobError extends Error {}

export class JobStore {
  private jobs: Job[] = [];
  private loaded = false;
  constructor(private readonly kv: KV) {}

  async load(): Promise<Job[]> {
    const raw = await this.kv.getItem(JOBS_KEY);
    this.jobs = [];
    if (raw) {
      try {
        const arr = JSON.parse(raw) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            const r = JobSchema.safeParse(item);
            if (r.success) this.jobs.push(r.data);
          }
        }
      } catch {
        /* corrupted: start empty, keep nothing half-parsed */
      }
    }
    this.loaded = true;
    return this.list();
  }

  list(): Job[] {
    return [...this.jobs].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  async upsert(job: Job): Promise<void> {
    if (!this.loaded) await this.load();
    const parsed = JobSchema.parse(job);
    const s = serializeJob(parsed);
    if (FORBIDDEN.test(s)) throw new UnsafeJobError('refusing to persist a job that contains sensitive-looking fields');
    const i = this.jobs.findIndex((j) => j.id === parsed.id);
    if (i >= 0) this.jobs[i] = parsed;
    else this.jobs.push(parsed);
    this.jobs = this.list().slice(0, MAX_JOBS);
    await this.persist();
  }

  async remove(id: string): Promise<void> {
    this.jobs = this.jobs.filter((j) => j.id !== id);
    await this.persist();
  }

  async clear(): Promise<void> {
    this.jobs = [];
    await this.kv.removeItem(JOBS_KEY);
  }

  private async persist() {
    await this.kv.setItem(JOBS_KEY, `[${this.jobs.map((j) => serializeJob(j)).join(',')}]`);
  }
}
