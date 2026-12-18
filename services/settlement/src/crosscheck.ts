/**
 * Independent recomputation check (infra/railway/settlement): the cron job indexes its own copy of the chain data and
 * computes every epoch root itself; this compares those roots with what the public API serves (/v1/epochs), both the
 * API's computed snapshot root and any root already published on-chain. Any difference is a mismatch to investigate
 * before a root is proposed or after one was.
 */
import type { EpochRow } from './epochs.ts';

export interface RootComparison {
  compared: number;
  onlyLocal: number[];
  onlyApi: number[];
  mismatches: { epoch: number; local: string; api: string; which: 'computed' | 'onchain' }[];
}

export interface ApiEpoch {
  epoch: number;
  computed?: { root?: string } | null;
  onchainRoot?: { root?: string; vetoed?: boolean } | null;
}

const isApiEpoch = (x: unknown): x is ApiEpoch => !!x && typeof x === 'object' && Number.isSafeInteger((x as ApiEpoch).epoch);

export function compareRoots(local: readonly EpochRow[], apiItems: readonly unknown[]): RootComparison {
  const mine = new Map<number, string>();
  // listSnapshots is newest first per epoch: keep the first (latest non-superseded) row.
  for (const r of local) if (!mine.has(r.epoch)) mine.set(r.epoch, r.root.toLowerCase());
  const api = new Map(apiItems.filter(isApiEpoch).map((e) => [e.epoch, e]));
  const out: RootComparison = { compared: 0, onlyLocal: [], onlyApi: [], mismatches: [] };
  for (const [epoch, root] of mine) {
    const a = api.get(epoch);
    if (!a || (!a.computed?.root && !a.onchainRoot?.root)) {
      out.onlyLocal.push(epoch);
      continue;
    }
    out.compared++;
    if (a.computed?.root && a.computed.root.toLowerCase() !== root) out.mismatches.push({ epoch, local: root, api: a.computed.root.toLowerCase(), which: 'computed' });
    if (a.onchainRoot?.root && !a.onchainRoot.vetoed && a.onchainRoot.root.toLowerCase() !== root) out.mismatches.push({ epoch, local: root, api: a.onchainRoot.root.toLowerCase(), which: 'onchain' });
  }
  for (const [epoch, a] of api) if (!mine.has(epoch) && (a.computed?.root || a.onchainRoot?.root)) out.onlyApi.push(epoch);
  return out;
}

/**
 * Validate the API's /v1/epochs body before comparing (red team SET-02). It used to be read as `items ?? []`, so a
 * broken or tampered API answering `{}`, `{"items":null}` or entries without an epoch number made every local root
 * look "only local" and the cross-check exited 0 (green) without comparing anything. Duplicate epochs are refused
 * too: the last one would silently win.
 */
export function parseApiEpochs(body: unknown): ApiEpoch[] {
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error('API /epochs: response has no items array');
  const seen = new Set<number>();
  for (const x of items) {
    if (!isApiEpoch(x)) throw new Error('API /epochs: an item has no integer epoch');
    if (seen.has(x.epoch)) throw new Error(`API /epochs: epoch ${x.epoch} listed twice`);
    seen.add(x.epoch);
    for (const r of [x.computed?.root, x.onchainRoot?.root]) {
      if (r !== undefined && r !== null && !/^0x[0-9a-fA-F]{64}$/.test(r)) throw new Error(`API /epochs: epoch ${x.epoch} has a malformed root`);
    }
  }
  return items as ApiEpoch[];
}
