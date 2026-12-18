import { useEffect, useState } from 'react';
import { FEATURES, AVAILABILITY_LABELS, PRIVACY_ADDON_LIVE, getFeature } from '../lib/domain.ts';
import { Avail } from '../components/Availability.tsx';
import { API_URL } from '../config.ts';
import { fetchFees, fetchLiveStatus, type ChainFreshness, type FeeTableLive, type LiveStatus } from '../lib/api.ts';

type Live = { kind: 'loading' } | { kind: 'ok'; s: LiveStatus; fees: FeeTableLive | null; at: number } | { kind: 'down'; at: number };
/** Health of a running service, or (for something not running yet) one of the allowed feature-state labels. */
type State = 'Operational' | 'Degraded' | 'Down' | 'Checking' | 'Unknown' | 'Launching soon' | 'Coming soon';

// Same thresholds as services/monitoring/alert-rules.json (indexer_lag_warn / indexer_lag_crit / indexer_stale).
const LAG_WARN = 20_000n;
const LAG_DOWN = 200_000n;
const STALE_S = 3600;
const REFRESH_MS = 60_000;

function indexerState(c: ChainFreshness | undefined): { state: State; detail: string } {
  if (!c || c.indexedTo === null) return { state: 'Down', detail: 'The API answers but reports no indexed data for chain 4663.' };
  const lag = c.lagBlocks === null ? null : BigInt(c.lagBlocks);
  const detail = `Indexed to block ${Number(c.indexedTo).toLocaleString('en-US')} · finalized ${c.finalizedBlock ? Number(c.finalizedBlock).toLocaleString('en-US') : 'n/a'} · lag ${lag === null ? 'unknown' : `${lag.toLocaleString('en-US')} blocks`} · last advanced ${c.ageSeconds === null ? 'n/a' : c.ageSeconds < 120 ? `${c.ageSeconds} s ago` : `${Math.round(c.ageSeconds / 60)} min ago`}${c.reorgsHandled ? ` · ${c.reorgsHandled} reorg(s) handled` : ''}`;
  if (lag === null || lag > LAG_DOWN) return { state: 'Down', detail };
  if (lag > LAG_WARN || (c.ageSeconds ?? 0) > STALE_S) return { state: 'Degraded', detail };
  return { state: 'Operational', detail };
}

export default function Status() {
  const [live, setLive] = useState<Live>({ kind: 'loading' });
  useEffect(() => {
    let ctrl = new AbortController();
    const load = () => {
      ctrl.abort();
      ctrl = new AbortController();
      const c = ctrl;
      fetchLiveStatus(c.signal)
        .then(async (s) => {
          const fees = await fetchFees(c.signal).catch(() => null);
          if (!c.signal.aborted) setLive({ kind: 'ok', s, fees, at: Date.now() });
        })
        .catch(() => !c.signal.aborted && setLive({ kind: 'down', at: Date.now() }));
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => (clearInterval(t), ctrl.abort());
  }, []);

  const ok = live.kind === 'ok' ? live : null;
  const idx = ok ? indexerState(ok.s.chains.find((c) => c.chainId === 4663)) : null;
  const contracts: { state: State; detail: string } = !ok?.fees
    ? live.kind === 'loading'
      ? { state: 'Checking', detail: '' }
      : { state: 'Unknown', detail: 'The API did not report the fee contract’s state (GET /v1/fees).' }
    : ok.fees.source === 'onchain-events' || ok.fees.source === 'deployment-start'
      ? { state: 'Operational', detail: `Deployed on Robinhood Chain. Fee contract ${ok.fees.address!.slice(0, 10)}…${ok.fees.address!.slice(-6)}${ok.fees.source === 'onchain-events' ? ' is indexed.' : ' (its events are not indexed yet).'}` }
      : { state: 'Coming soon', detail: 'The API reports no fee contract on this chain.' };
  const rewards = getFeature('weekly-rewards');
  const settlement: { state: State; detail: string } = rewards.availability === 'Live'
    ? { state: 'Operational', detail: 'Weekly results are published with a 2-day check period, then anyone can claim.' }
    : { state: rewards.availability, detail: 'Starts once $OMEGA has launched and the rewards plan is signed.' };
  const rows: { name: string; state: State; detail: string }[] = [
    { name: 'Website', state: 'Operational', detail: 'You are reading it.' },
    { name: 'Public API', state: live.kind === 'loading' ? 'Checking' : ok ? 'Operational' : 'Down', detail: ok ? `GET /v1/health answered “ok” at ${new Date(ok.s.health.time).toUTCString().replace(/^\w+, /, '')}${ok.s.health.version ? ` · version ${ok.s.health.version}` : ''}` : live.kind === 'down' ? `${API_URL} did not answer.` : '' },
    { name: 'Indexer · Robinhood Chain 4663', state: idx?.state ?? (live.kind === 'loading' ? 'Checking' : 'Down'), detail: idx?.detail ?? (live.kind === 'down' ? 'Unknown while the API is unreachable.' : '') },
    { name: 'OMEGA contracts', ...contracts },
    { name: 'Settlement (weekly rewards)', ...settlement },
    PRIVACY_ADDON_LIVE ? { name: 'Privacy relayer', state: 'Operational', detail: 'relay.omegavault.tech sends private withdrawals and publishes the pools’ association set.' } : { name: 'Privacy relayer', state: 'Coming soon', detail: 'Opens with privacy pools.' },
    { name: 'Web app', state: 'Operational', detail: 'app.omegavault.tech, with its built-in wallet. Nothing to install.' },
  ];
  const overall = live.kind === 'loading' ? 'Checking live services…' : !ok ? 'The public API is not reachable.' : rows.some((r) => r.state === 'Down') ? 'Something is down.' : rows.some((r) => r.state === 'Degraded') ? 'Running, with a delay.' : 'Everything that runs is running.';

  return (
    <div className="page page-top status">
      <div className="kicker"><span className="micro">Status</span><span className="micro muted">Live: {API_URL}/health and /status · refreshes every minute</span></div>
      <h1 className="display status-title">{overall}</h1>
      <section aria-labelledby="live-h" className="status-live" data-testid="status-live" data-state={live.kind}>
        <h2 id="live-h" className="title">Services</h2>
        <table className="ledger data">
          <caption className="micro">{ok ? `Checked ${new Date(ok.at).toUTCString().replace(/^\w+, /, '')}` : live.kind === 'down' ? `Checked ${new Date(live.at).toUTCString().replace(/^\w+, /, '')}` : 'Checking…'}</caption>
          <thead><tr><th>component</th><th>state</th><th>detail</th></tr></thead>
          <tbody aria-live="polite">{rows.map((r) => <tr key={r.name} data-state={r.state}><td>{r.name}</td><td><b>{r.state}</b></td><td>{r.detail || 'n/a'}</td></tr>)}</tbody>
        </table>
        <p className="muted">Operational: answering and the indexer is within {LAG_WARN.toLocaleString('en-US')} blocks of the finalized head. Degraded: further behind, or no progress for an hour. Down: not answering, or more than {LAG_DOWN.toLocaleString('en-US')} blocks behind. These are the same thresholds the operations monitoring uses. Incident history: none published.</p>
      </section>
      <section className="status-reg" aria-labelledby="reg-h">
        <h2 id="reg-h" className="title">Every feature, by state</h2>
        {AVAILABILITY_LABELS.map((label) => {
          const fs = FEATURES.filter((f) => f.availability === label);
          if (!fs.length) return null;
          return (
            <section key={label} className="reg-group">
              <h3 className="micro">{label} · {fs.length}</h3>
              <ul className="feat-rows">{fs.map((f) => <li key={f.id}><span className="feat-name">{f.name}</span><Avail id={f.id} /><span className="feat-text muted">{f.availabilityText}</span></li>)}</ul>
            </section>
          );
        })}
        <p className="data muted">Registry verified {FEATURES[0]?.verifiedOn}.</p>
      </section>
    </div>
  );
}
