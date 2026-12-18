/**
 * Request-id ledger (dedupe). Mutating requests are recorded in chrome.storage.session *before* they run
 * (`pending`) and their response afterwards (`done`). Because storage.session survives a service-worker restart
 * (it is cleared only when the browser exits), a request id that is replayed after the worker was killed — by a
 * popup that re-sends on reconnect, or by a retrying page — is answered from the ledger and never executed twice.
 * A request that was `pending` when the worker died is answered `in_progress`; the caller must re-read state
 * (the job store is the source of truth) instead of re-sending a new action.
 */
import type { StorageArea } from '../platform/ext.ts';
import type { Response } from './messages.ts';
import { REQUEST_LEDGER_TTL_MS } from './constants.ts';

const PREFIX = 'omega.req.';
type Entry = { status: 'pending'; at: number } | { status: 'done'; at: number; response: Response | null };

export class RequestLedger {
  /**
   * `begin` is a read-then-write on storage. Without serialization two copies of the same request id delivered in the
   * same tick both read "new" and both execute (red team RT-E2). One worker handles every message, so an in-process
   * queue is enough; across restarts the stored `pending` entry still answers `in_progress`.
   */
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly session: StorageArea, private readonly now: () => number) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private key(senderKey: string, id: string) {
    return `${PREFIX}${senderKey}|${id}`;
  }

  /** Returns a previous outcome, or undefined if this id is new (and marks it pending). */
  begin(senderKey: string, id: string): Promise<{ replay: 'pending' } | { replay: 'done'; response: Response | null } | undefined> {
    return this.serial(() => this.beginUnsafe(senderKey, id));
  }

  private async beginUnsafe(senderKey: string, id: string): Promise<{ replay: 'pending' } | { replay: 'done'; response: Response | null } | undefined> {
    const k = this.key(senderKey, id);
    const prev = (await this.session.get(k))[k] as Entry | undefined;
    if (prev && this.now() - prev.at < REQUEST_LEDGER_TTL_MS) {
      return prev.status === 'pending' ? { replay: 'pending' } : { replay: 'done', response: prev.response };
    }
    await this.session.set({ [k]: { status: 'pending', at: this.now() } satisfies Entry });
    return undefined;
  }

  async finish(senderKey: string, id: string, response: Response | null): Promise<void> {
    await this.session.set({ [this.key(senderKey, id)]: { status: 'done', at: this.now(), response } satisfies Entry });
  }

  async prune(): Promise<number> {
    const all = await this.session.get(null);
    const stale = Object.entries(all)
      .filter(([k, v]) => k.startsWith(PREFIX) && this.now() - ((v as Entry).at ?? 0) >= REQUEST_LEDGER_TTL_MS)
      .map(([k]) => k);
    if (stale.length) await this.session.remove(stale);
    return stale.length;
  }
}
