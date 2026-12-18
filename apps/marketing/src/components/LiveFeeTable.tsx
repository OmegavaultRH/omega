import { useEffect, useState } from 'react';
import { FEE_NOTICE_LINE, FEE_SCHEDULE, FREE_PRODUCTS, formatFeeBps } from '@omega/domain/fees';
import { API_URL } from '../config.ts';
import { EXPLORER, fetchFees, type FeeTableLive } from '../lib/api.ts';

type State = { kind: 'loading' } | { kind: 'ok'; t: FeeTableLive } | { kind: 'down' };

const utc = (s: number) => new Date(s * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC').replace(/^\w+, /, '');

/**
 * The fee table, read live from the public API (/v1/fees: replayed from the fee contract's events once it is deployed).
 * Until the API answers, and whenever it cannot be reached, the approved starting values are shown and labelled as
 * such: never presented as live.
 */
export function LiveFeeTable() {
  const [s, setS] = useState<State>({ kind: 'loading' });
  useEffect(() => {
    const ctrl = new AbortController();
    fetchFees(ctrl.signal)
      .then((t) => setS({ kind: 'ok', t }))
      .catch(() => !ctrl.signal.aborted && setS({ kind: 'down' }));
    return () => ctrl.abort();
  }, []);

  // The fee contract is deployed on Robinhood Chain (2026-12-15): 'deployment-start' = the rates it was deployed with,
  // before the API has indexed its events.
  const live = s.kind === 'ok' && (s.t.source === 'onchain-events' || s.t.source === 'deployment-start') ? s.t : null;
  const hours = Math.round((live?.timelockSeconds ?? 172_800) / 3600);
  const rows = live
    ? live.rows.map((r) => ({ key: r.productId, label: r.label, fee: formatFeeBps(r.bps), next: r.pending ? `${formatFeeBps(r.pending.bps)} from ${utc(r.pending.eta)}` : null, appliesTo: r.appliesTo ?? 'n/a' }))
    : FEE_SCHEDULE.filter((f) => !f.addOn).map((f) => ({ key: f.key, label: f.label, fee: formatFeeBps(f.startingBps), next: null as string | null, appliesTo: f.appliesTo }));
  const scheduled = live ? live.rows.filter((r) => r.pending) : [];

  const caption =
    s.kind === 'loading'
      ? 'Approved starting fees · checking the live fee table…'
      : s.kind === 'down'
        ? 'Fees the fee contract was deployed with · live fee table not reachable right now'
        : live
          ? live.source === 'deployment-start'
            ? 'Live · the rates the fee contract was deployed with (its events are not indexed yet)'
            : 'Live · read from the fee contract’s finalized events'
          : 'Approved starting fees · not charged yet (fee contract not deployed)';

  return (
    <section className="proof-method" id="fees" aria-labelledby="fees-h" data-testid="proof-fees" data-fee-source={live ? 'onchain' : s.kind === 'ok' ? 'approved-defaults' : s.kind}>
      <h2 className="title" id="fees-h">Fees</h2>
      <p><b>{live ? `Fee changes are announced ${hours} hours ahead. Lower fees apply at once. No fee can ever be above 1.00%.` : FEE_NOTICE_LINE}</b></p>
      <table className="ledger data">
        <caption className="micro">{caption}</caption>
        <thead><tr><th>what</th><th>fee</th><th>when it applies</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key}><td>{r.label}</td><td>{r.fee}{r.next ? <><br /><span className="muted">announced: {r.next}</span></> : null}</td><td>{r.appliesTo}</td></tr>)}</tbody>
      </table>
      <p className="muted" aria-live="polite">
        No Omega fee: {FREE_PRODUCTS.join(', ')}.{' '}
        {live
          ? <>Scheduled changes: {scheduled.length ? scheduled.map((r) => `${r.label} ${formatFeeBps(r.bps)} → ${formatFeeBps(r.pending!.bps)} on ${utc(r.pending!.eta)}`).join('; ') : 'none'}. Contract <a className="textlink" href={`${EXPLORER}/address/${live.address}`} target="_blank" rel="noopener noreferrer">{live.address!.slice(0, 10)}…{live.address!.slice(-6)}</a>{live.provenance ? `, indexed to block ${live.provenance.toBlock}` : ''}.</>
          : <>Scheduled changes: unknown while the live table can’t be read. This table reads the deployed fee contract live from {API_URL.replace(/^https?:\/\//, '')}.</>}{' '}
        Every Omega product fee goes to the FeeCollector and is split 40 / 50 / 10 as shown above.
      </p>
    </section>
  );
}
