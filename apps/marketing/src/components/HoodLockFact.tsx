import { useEffect, useState } from 'react';
import { Stamp } from '@omega/design';
import { API_URL } from '../config';
import { EXPLORER, fetchHoodLockStats, type HoodLockStats } from '../lib/api';
import { LOCKER } from '../content/chain';
import { apiDownText } from '../lib/apiText';
import { omegaToken } from '../lib/domain';

type S = { kind: 'loading' } | { kind: 'ok'; s: HoodLockStats } | { kind: 'down'; reason: string };
const n = (x: number) => x.toLocaleString('en-US');
const blk = (x: string) => BigInt(x).toLocaleString('en-US');
const age = (sec: number) => sec < 90 ? `${sec} s` : sec < 5400 ? `${Math.round(sec / 60)} min` : sec < 172800 ? `${Math.round(sec / 3600)} h` : `${Math.round(sec / 86400)} days`;

/** The one real, live fact on this site today: HoodLock's locker activity, with source, block range and freshness.
 *  Omega's own numbers stay empty; this is HoodLock's contract, read only. */
export function HoodLockFact({ compact = false }: { compact?: boolean }) {
  const [st, setSt] = useState<S>({ kind: 'loading' });
  useEffect(() => {
    const c = new AbortController();
    fetchHoodLockStats(c.signal).then((s) => setSt({ kind: 'ok', s }), (e: Error) => { if (!c.signal.aborted) setSt({ kind: 'down', reason: e.message }); });
    return () => c.abort();
  }, []);
  return (
    <section className={`hl-fact${compact ? ' is-compact' : ''}`} aria-labelledby="hl-h" aria-live="polite">
      <header className="hl-head">
        <h2 id="hl-h" className="title">HoodLock locker · real data</h2>
        {st.kind === 'ok' && st.s.indexed && st.s.cutoff === 'finalized block tag' ? <Stamp kind="final" detail="Live" /> : st.kind === 'ok' && st.s.indexed ? <Stamp kind="unknown" detail="finality not recorded" /> : st.kind === 'loading' ? <Stamp kind="pending" detail="asking the API" /> : <Stamp kind="unknown" detail="not reachable" />}
      </header>
      {st.kind === 'ok' && st.s.totals && st.s.indexedRange ? (
        <>
          <dl className="hl-nums">
            <div><dt className="micro">Locks created</dt><dd className="display">{n(st.s.totals.locksCreated)}</dd></div>
            <div><dt className="micro">Withdrawn</dt><dd className="display">{n(st.s.totals.withdrawals)}</dd></div>
            <div><dt className="micro">Still locked at indexed head</dt><dd className="display">{n(st.s.totals.stillLockedAtIndexedHead)}</dd></div>
            <div><dt className="micro">Unlocked, not yet withdrawn</dt><dd className="display">{n(st.s.totals.notWithdrawn - st.s.totals.stillLockedAtIndexedHead)}</dd></div>
            <div><dt className="micro">Distinct tokens</dt><dd className="display">{n(st.s.totals.distinctTokens)}</dd></div>
          </dl>
          <dl className="rows hl-src">
            <div><dt>Source</dt><dd className="data">HoodLock locker <a className="textlink" href={`${EXPLORER}/address/${st.s.locker}`} target="_blank" rel="noopener noreferrer">{st.s.locker.slice(0, 8)}…{st.s.locker.slice(-6)}</a> · Robinhood Chain {st.s.chainId} · events, not balances</dd></div>
            <div><dt>Block range</dt><dd className="data">first event {blk(st.s.indexedRange.firstEventBlock)} → indexed to {blk(st.s.indexedRange.toBlock)} ({st.s.cutoff ?? 'cutoff unknown'})</dd></div>
            {st.s.freshness && <div><dt>Freshness</dt><dd className="data">last indexed {age(st.s.freshness.ageSeconds)} ago · at that moment {String(st.s.freshness.lagBlocks)} blocks behind finalized</dd></div>}
            <div><dt>Means</dt><dd>Activity on HoodLock’s existing locker. It is not Omega usage and not TVL. {omegaToken() ? 'Only $OMEGA locks can earn Omega rewards, once weekly rewards start.' : 'No lock here earns Omega rewards: $OMEGA does not exist yet.'}</dd></div>
          </dl>
        </>
      ) : st.kind === 'ok' ? (
        <p className="muted">The API is up but the locker is not indexed on this server yet. Nothing is shown rather than guessed.</p>
      ) : st.kind === 'down' ? (
        <p className="muted">{apiDownText(st.reason, API_URL)} <span className="data">({st.reason})</span> The locker itself is public: <a className="textlink" href={`${EXPLORER}/address/${LOCKER}`} target="_blank" rel="noopener noreferrer">read it on the explorer</a>.</p>
      ) : <p className="micro muted">Asking {API_URL} …</p>}
    </section>
  );
}
