/**
 * Across / Relay transfers sent from this browser: stored, followed app-wide, and shown as one popup each
 * (owner 2026-12-17): "Bridging · on its way" (stays) → "Arrived" (same popup, check animation), then forgotten.
 * Problems (refund, delay, failure) stay as a popup until closed and in the Bridge page's list.
 */
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { useFeedback } from '@omega/design';
import { acrossDepositStatus, readAcrossDeposit, relayRequestStatus, type AcrossStatus, type RelayStatus } from '@omega/chain';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { chainName } from '../flows/bridge.ts';
import type { TrackedPartner } from '../flows/partnerBridge.ts';
import { createStore, useStore } from '../lib/store.ts';
import { jobs } from '../jobs/jobStore.ts';
import { useJobs } from '../app/hooks.ts';
import { load, save } from '../lib/persist.ts';

const name = (id: number) => (id === 4663 ? 'Robinhood Chain' : chainName(id));

/** A tracked transfer, plus what the popup says (amounts and route, kept from the quote). */
export type WatchedPartner = TrackedPartner & { send?: string; receive?: string; route?: string };

const TrackedSchema = z
  .array(z.object({ provider: z.enum(['across', 'relay']), originChainId: z.number().int(), txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), destinationChainId: z.number().int(), at: z.number().int(), send: z.string().max(80).optional(), receive: z.string().max(80).optional(), route: z.string().max(40).optional() }))
  .max(50);
export const bridgeTracked = createStore<WatchedPartner[]>(load('bridgePartnerTracked', TrackedSchema, []) as WatchedPartner[]);
bridgeTracked.subscribe(() => save('bridgePartnerTracked', bridgeTracked.get()));

type PartnerFill = { fill: AcrossStatus | RelayStatus; onchain: Awaited<ReturnType<typeof readAcrossDeposit>> | null };
/** Across / Relay status of one transfer (shared cache with the tracker card). */
export function usePartnerFill(t: { provider: 'across' | 'relay'; originChainId: number; txHash: `0x${string}` | string; requestId?: string } | null) {
  return useQuery<PartnerFill>(t ? `bridge:partner:${t.provider}:${t.txHash}` : null, async () => {
    const x = t!;
    const rc = readClient(x.originChainId);
    const onchain = x.provider === 'across' ? await readAcrossDeposit(rc, x.txHash as `0x${string}`) : null;
    const fill = x.provider === 'across' ? await acrossDepositStatus(x.originChainId, x.txHash as `0x${string}`) : x.requestId ? await relayRequestStatus(x.requestId as `0x${string}`) : ({ status: 'unknown', destinationTxHashes: [], originTxHashes: [], observedAt: Date.now(), source: 'no request id' } as RelayStatus);
    return { data: { fill, onchain }, source: `${rc.provider} + ${fill.source}`, ...(onchain?.block !== undefined ? { block: onchain.block } : {}) };
  }, { refetchMs: 6_000, timeoutMs: 30_000 });
}

/** Plain words for a provider status. */
export const FILL_WORD: Record<string, { word: string; tone: 'wait' | 'done' | 'warn' }> = {
  not_indexed: { word: 'On its way', tone: 'wait' },
  waiting: { word: 'On its way', tone: 'wait' },
  pending: { word: 'On its way', tone: 'wait' },
  submitted: { word: 'Arriving', tone: 'wait' },
  slow_fill_requested: { word: 'Slower than usual', tone: 'wait' },
  delayed: { word: 'Delayed', tone: 'warn' },
  filled: { word: 'Arrived', tone: 'done' },
  success: { word: 'Arrived', tone: 'done' },
  refunded: { word: 'Refunded', tone: 'warn' },
  expired: { word: 'Refund coming', tone: 'warn' },
  failure: { word: 'Failed', tone: 'warn' },
  unknown: { word: 'Checking', tone: 'wait' },
};

/** Short, friendly status lines. */
const FILL_PLAIN: Record<string, string> = {
  not_indexed: 'Sent. Waiting for the bridge to pick it up, usually a few seconds.',
  waiting: 'Sent. Waiting for the bridge to pick it up, usually a few seconds.',
  pending: 'The bridge has it and is paying out on the other chain.',
  submitted: 'Paying out on the other chain now.',
  slow_fill_requested: 'Taking the slow path. It can take a few hours, nothing is lost.',
  delayed: 'Delayed at the bridge. Nothing is lost; check again later.',
  filled: 'Arrived.',
  success: 'Arrived.',
  refunded: 'It was refunded to your address on the sending chain.',
  expired: 'Not paid out in time. A refund to your sending address follows; it can take a few hours.',
  failure: 'The bridge reports a problem. It refunds by its own terms.',
  unknown: 'Checking with the bridge…',
};
export const fillPlain = (st?: string) => FILL_PLAIN[st ?? 'unknown'] ?? FILL_PLAIN.unknown!;

/** After this long without a payout, the popup stops saying "usually seconds" (owner 2026-12-20: a stuck deposit showed it for minutes). */
export const SLOW_BRIDGE_MS = 2 * 60_000;

/** What a slow transfer's popup says: nothing is lost, and when the refund starts if nobody pays out. */
export function slowBridgeText(fillDeadline?: number): string {
  if (!fillDeadline) return 'The bridge has not paid out yet. Nothing is lost: if it is not paid out in time, it is refunded to your sending address.';
  const at = new Date(fillDeadline * 1000);
  const hhmm = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `The bridge has not paid out yet. Nothing is lost: if it is not paid out by ${hhmm}, it is refunded to your sending address (that can take a few hours more).`;
}

/** True when the status is a problem the user should see (refund, delay, failure). */
export const isProblem = (st?: string) => (FILL_WORD[st ?? ''] ?? FILL_WORD.unknown!).tone === 'warn';

/** Bridge job states that still wait for the other chain. */
const BRIDGE_OPEN = new Set(['source_submitted', 'source_finalized', 'relaying', 'destination_submitted', 'unknown']);

/**
 * Moves the bridge's job on once the provider reports the end (owner 2026-12-17: "3 waiting to confirm" stayed forever,
 * because nothing moved bridge jobs past "sent"). Arrived → destination_finalized, refunded → refunded.
 */
export function settleBridgeJob(txHash: string, status: string | undefined, info: { fillTx?: string; refundTx?: string; block?: bigint } = {}): void {
  const tone = (FILL_WORD[status ?? ''] ?? FILL_WORD.unknown!).tone;
  if (tone === 'wait' && status !== 'refunded') return;
  const js = jobs();
  const hit = js.list().find((x) => x.job.flow === 'bridge' && (x.job.sourceTxHash ?? x.job.txHash)?.toLowerCase() === txHash.toLowerCase());
  if (!hit || !BRIDGE_OPEN.has(hit.job.state)) return;
  const id = hit.job.id;
  const go = (e: Parameters<typeof js.dispatch>[1]) => js.dispatch(id, e);
  const block = info.block ?? 0n;
  if (tone === 'done') {
    go({ type: 'SOURCE_FINALIZED', block });
    go({ type: 'DESTINATION_SUBMITTED', txHash: (info.fillTx ?? txHash) as `0x${string}` });
    go({ type: 'DESTINATION_FINALIZED', block });
  } else if (status === 'refunded') {
    go({ type: 'SOURCE_FINALIZED', block });
    go({ type: 'REFUNDED', ...(info.refundTx ? { txHash: info.refundTx as `0x${string}` } : {}) });
  }
}

const fillInfo = (d: PartnerFill | undefined) => {
  if (!d) return {};
  const f = d.fill as AcrossStatus & RelayStatus;
  const fillTx = f.fillTx ?? f.destinationTxHashes?.[0];
  return { ...(fillTx ? { fillTx } : {}), ...(f.refundTx ? { refundTx: f.refundTx } : {}), ...(d.onchain?.block !== undefined ? { block: d.onchain.block } : {}) };
};

/** A bridge job sent earlier that this browser no longer follows (no popup): ask Across once and settle it quietly. */
function SettleOld({ txHash, chainId }: { txHash: string; chainId: number }) {
  const q = usePartnerFill({ provider: 'across', originChainId: chainId, txHash });
  const st = q.data?.fill.status;
  useEffect(() => settleBridgeJob(txHash, st, fillInfo(q.data)), [st, txHash, q.data]);
  return null;
}

function WatchOne({ t }: { t: WatchedPartner }) {
  const { toast } = useFeedback();
  const q = usePartnerFill(t);
  const st = q.data?.fill.status;
  const w = st ? FILL_WORD[st] ?? FILL_WORD.unknown! : null;
  const seenOpen = useRef(false);
  const key = `bridge:${t.txHash}`;
  const route = `${t.send ? `${t.send} ` : ''}${name(t.originChainId)} → ${name(t.destinationChainId)}${t.route ? ` via ${t.route}` : ''}`;
  // Re-evaluated on every status poll (6 s), so the popup changes once the transfer passes SLOW_BRIDGE_MS.
  const slow = !!w && w.tone === 'wait' && Date.now() - t.at > SLOW_BRIDGE_MS;
  const fillDeadline = q.data?.onchain?.deposits[0]?.fillDeadline;
  useEffect(() => {
    if (!w) return;
    settleBridgeJob(t.txHash, st, fillInfo(q.data));
    if (w.tone === 'done') {
      // Already arrived before we ever showed it (page reopened later): forget it quietly.
      if (seenOpen.current) toast({ key, title: 'Arrived', body: `${t.receive ?? 'Your money'} is on ${name(t.destinationChainId)}.`, stamp: 'final', timeout: 7000 });
      bridgeTracked.set((all) => all.filter((x) => x.txHash !== t.txHash));
      return;
    }
    if (w.tone === 'warn') {
      if (seenOpen.current || Date.now() - t.at < 6 * 3600_000) toast({ key, title: w.word, body: `${route}. ${fillPlain(st)}`, stamp: 'blocked', timeout: 0 });
      seenOpen.current = true;
      return;
    }
    seenOpen.current = true;
    if (slow) {
      toast({ key, title: 'Taking longer than usual', body: `${route}. ${slowBridgeText(fillDeadline)}`, stamp: 'pending', timeout: 0 });
      return;
    }
    toast({ key, title: 'Bridging', body: `${route}. ${st === 'pending' || st === 'submitted' ? 'Paying out now, usually seconds.' : 'On its way.'}`, stamp: 'pending', timeout: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w?.word, st, slow, fillDeadline]);
  return null;
}

/** Mounted once in the app shell: one watcher per transfer on its way. */
export function BridgeWatch() {
  const list = useStore(bridgeTracked);
  // Only recent ones are followed (older ones were already settled or need the Bridge page list).
  const open = list.filter((t) => Date.now() - t.at < 7 * 24 * 3600_000);
  const followed = new Set(list.map((t) => t.txHash.toLowerCase()));
  // Bridge jobs still "waiting" that no popup follows: Across ones are asked once more; others that are a day old
  // (Relay without its request id) become "status unknown" instead of waiting forever.
  const stale = useJobs().filter((j) => j.job.flow === 'bridge' && BRIDGE_OPEN.has(j.job.state) && j.job.state !== 'unknown' && !followed.has((j.job.sourceTxHash ?? j.job.txHash ?? '').toLowerCase()));
  useEffect(() => {
    for (const j of stale) {
      if (/across/i.test(j.meta.title) || Date.now() - j.job.updatedAt < 24 * 3600_000) continue;
      jobs().dispatch(j.job.id, { type: 'STATUS_UNKNOWN', message: 'No answer from the bridge for this transfer. Check it on the explorer.' });
    }
  }, [stale]);
  return (
    <>
      {open.map((t) => (
        <WatchOne key={t.txHash} t={t} />
      ))}
      {stale
        .filter((j) => /across/i.test(j.meta.title) && (j.job.sourceTxHash ?? j.job.txHash))
        .slice(0, 10)
        .map((j) => (
          <SettleOld key={j.job.id} txHash={(j.job.sourceTxHash ?? j.job.txHash)!} chainId={j.job.material.chainId} />
        ))}
    </>
  );
}
