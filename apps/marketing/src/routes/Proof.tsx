import { HoodLockFact } from '../components/HoodLockFact.tsx';
import { useEffect, useMemo, useState } from 'react';
import { EmptyState, Button } from '@omega/design';
import { API_URL } from '../config.ts';
import { ApiUnavailable, EXPLORER, fetchDataset, formatUnits, isEmpty, type Dataset } from '../lib/api.ts';
import { buildDemoDataset } from '../content/demoProof.ts';
import { Link } from '../lib/router.tsx';
import { LiveFeeTable } from '../components/LiveFeeTable.tsx';
import { apiDownText } from '../lib/apiText.ts';
import { economicsState, omegaLaunchText } from '../lib/domain.ts';

type Live = { kind: 'loading' } | { kind: 'down'; reason: string } | { kind: 'bad'; reason: string } | { kind: 'ok'; data: Dataset };
type Lane = 'in' | 'hoodlock' | 'lockers' | 'team';

const Tx = ({ h, demo }: { h: string | null; demo: boolean }) =>
  demo ? <span className="muted">demo · no transaction</span> : h ? <a className="textlink" href={`${EXPLORER}/tx/${h}`} target="_blank" rel="noopener noreferrer">{h.slice(0, 10)}…{h.slice(-6)}</a> : <span className="muted">·</span>;

function Machine({ d }: { d: Dataset }) {
  const [ai, setAi] = useState(0);
  const [open, setOpen] = useState<Lane | null>(null);
  const a = d.summary.byAsset[ai];
  if (!a) return null;
  const sym = a.asset.symbol, dec = a.asset.decimals;
  const f = (x: bigint | null) => (x === null ? 'n/a' : `${formatUnits(x, dec)} ${sym}`);
  const lanes: { k: Lane; pct: string; bps: string; who: string; v: bigint }[] = [
    { k: 'hoodlock', pct: '40', bps: '4000', who: 'HoodLock · buy and burn $LOCK', v: a.allocated.hoodlock },
    { k: 'lockers', pct: '50', bps: '5000', who: 'People who lock $OMEGA · paid weekly', v: a.allocated.lockers },
    { k: 'team', pct: '10', bps: '1000', who: 'Team and operations', v: a.allocated.team },
  ];
  const toggle = (k: Lane) => setOpen(open === k ? null : k);
  const receipts = d.receipts.filter((r) => r.asset.symbol === sym);
  const allocs = d.allocations.filter((x) => x.asset === sym || x.asset === a.asset.assetId);
  return (
    <div className="machine">
      {d.summary.byAsset.length > 1 && (
        <div className="x-steps" role="tablist" aria-label="Asset (amounts of different assets are never added together)">
          {d.summary.byAsset.map((x, i) => <button key={x.asset.assetId} type="button" role="tab" className="chip" aria-selected={i === ai} onClick={() => { setAi(i); setOpen(null); }}>{x.asset.symbol}</button>)}
        </div>
      )}
      <div className="m-press">
        <button type="button" className="m-trunk" aria-expanded={open === 'in'} onClick={() => toggle('in')}>
          <span className="micro">Received · {receipts.length} receipts</span>
          <span className="m-big data">{f(a.received)}</span>
          <span className="m-split"><span className="m-realized" style={{ flexGrow: Number(a.realized > 0n ? 1 : 0) }} /><span className="m-pending" style={{ flexGrow: a.pending > 0n ? 0.25 : 0 }} /></span>
          <span className="data">settled {f(a.realized)}<br />pending {f(a.pending)} <small>(not split yet)</small></span>
        </button>
        <svg className="m-flow" viewBox="0 0 200 300" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 105 C100 105 100 0 200 0 V116 C100 116 100 150 0 150Z" /><path d="M0 150 C100 150 100 124 200 124 V270 C100 270 100 195 0 195Z" /><path d="M0 195 C100 195 100 278 200 278 V300 C100 300 100 205 0 205Z" />
        </svg>
        <ol className="m-lanes">
          {lanes.map((l) => (
            <li key={l.k} className={`m-lane m-${l.k}`}>
              <button type="button" aria-expanded={open === l.k} onClick={() => toggle(l.k)}>
                <span className="display m-pct">{l.pct}<small>%</small></span>
                <span><b>{l.who}</b><span className="micro muted"> {l.bps} bps</span></span>
                <span className="data m-v">{f(l.v)}</span>
              </button>
            </li>
          ))}
          <li className="m-lane m-dust"><span className="micro">Dust held</span><span className="data">{a.allocated.dust.toString()} base units · carried forward</span></li>
        </ol>
      </div>
      {open && (
        <section className="m-detail" aria-label="Records">
          {open === 'in' && <>
            <table className="ledger data"><caption className="micro">Receipts · {sym}</caption>
              <thead><tr><th>receipt</th><th>product</th><th>amount</th><th>status</th><th>block</th><th>tx</th></tr></thead>
              <tbody>{receipts.map((r) => <tr key={r.receiptId}><td>{r.receiptId.length > 14 ? r.receiptId.slice(0, 10) + '…' : r.receiptId}</td><td>{r.productId.length > 24 ? r.productId.slice(0, 10) + '…' : r.productId}</td><td>{r.amount === null ? 'n/a' : formatUnits(r.amount, dec)}</td><td>{r.status}</td><td>{r.block}</td><td><Tx h={r.txHash} demo={d.demo} /></td></tr>)}</tbody>
            </table>
            <table className="ledger data"><caption className="micro">Settlements (40 / 50 / 10)</caption>
              <thead><tr><th>#</th><th>receipts</th><th>amount</th><th>40</th><th>50</th><th>10</th><th>dust</th><th>tx</th></tr></thead>
              <tbody>{allocs.length === 0 ? <tr><td colSpan={8}>No settlements yet.</td></tr> : allocs.map((x) => <tr key={x.settlementId}><td>{x.settlementId}</td><td>{x.receiptCount}</td><td>{formatUnits(x.amount, dec)}</td><td>{formatUnits(x.toBuyback, dec)}</td><td>{formatUnits(x.toRewards, dec)}</td><td>{formatUnits(x.toTeam, dec)}</td><td>{x.dustCarried.toString()}</td><td><Tx h={x.txHash} demo={d.demo} /></td></tr>)}</tbody>
            </table>
          </>}
          {open === 'hoodlock' && <>
            <table className="ledger data"><caption className="micro">Buybacks (purchases are recorded separately from burns)</caption>
              <thead><tr><th>event</th><th>in</th><th>$LOCK out</th><th>tx</th></tr></thead>
              <tbody>{d.buybacks.length === 0 ? <tr><td colSpan={4}>No buybacks. The $LOCK address and market are not confirmed yet.</td></tr> : d.buybacks.map((b, i) => <tr key={i}><td>{b.type}</td><td>{b.amountIn === null ? 'n/a' : formatUnits(b.amountIn, dec)}</td><td>{b.lockOut === null ? 'n/a' : formatUnits(b.lockOut, 18) + (d.demo ? ' (demo, 18 dp assumed)' : '')}</td><td><Tx h={b.txHash} demo={d.demo} /></td></tr>)}</tbody>
            </table>
            <table className="ledger data"><caption className="micro">Burns</caption>
              <thead><tr><th>kind</th><th>amount</th><th>tx</th></tr></thead>
              <tbody>{d.burns.length === 0 ? <tr><td colSpan={3}>No burns.</td></tr> : d.burns.map((b, i) => <tr key={i}><td>{b.kind.replace(/_/g, ' ')}</td><td>{b.amount === null ? 'n/a' : formatUnits(b.amount, 18)}</td><td><Tx h={b.txHash} demo={d.demo} /></td></tr>)}</tbody>
            </table>
          </>}
          {open === 'lockers' && (
            <table className="ledger data"><caption className="micro">Weekly epochs and claims</caption>
              <thead><tr><th>epoch</th><th>status</th><th>computed</th><th>on-chain root</th><th>per asset</th></tr></thead>
              <tbody>{d.epochs.length === 0 ? <tr><td colSpan={5}>No epochs. Settlement is gated until $OMEGA exists and the reward policy is approved.</td></tr> : d.epochs.map((e) => <tr key={e.epoch}><td>{e.epoch}</td><td>{e.status.replace(/_/g, ' ')}</td><td>{e.computed ? Object.entries(e.computed).map(([k, v]) => `${k}: ${String(v)}`).join(' · ') : 'n/a'}</td><td>{e.onchainRoot ? 'published' : 'none'}</td><td>{e.perAsset.length ? JSON.stringify(e.perAsset) : 'n/a'}</td></tr>)}</tbody>
            </table>
          )}
          {open === 'team' && (
            <table className="ledger data"><caption className="micro">Team ledger · disclosed destinations</caption>
              <thead><tr><th>event</th><th>asset</th><th>amount</th><th>destination</th><th>tx</th></tr></thead>
              <tbody>{d.team.length === 0 ? <tr><td colSpan={5}>No team transfers.</td></tr> : d.team.map((t, i) => <tr key={i}><td>{t.type}</td><td>{t.asset ?? 'n/a'}</td><td>{t.amount === null ? 'n/a' : formatUnits(t.amount, dec)}</td><td>{t.destination ?? 'n/a'}</td><td><Tx h={t.txHash} demo={d.demo} /></td></tr>)}</tbody>
            </table>
          )}
        </section>
      )}
      <p className="data muted m-prov">
        Source: {d.demo ? 'isolated demo dataset (made up)' : `${API_URL} · ${d.summary.provenance.source}`} · chain {d.summary.provenance.chainId} · blocks {d.summary.provenance.fromBlock}–{d.summary.provenance.toBlock} · finalized {d.summary.provenance.finalizedBlock}
        {d.freshness ? ` · indexer lag ${d.freshness.lagBlocks} blocks · updated ${d.freshness.ageSeconds} s ago` : ''}
      </p>
    </div>
  );
}

export default function Proof() {
  const [mode, setMode] = useState<'live' | 'demo'>('live');
  const [live, setLive] = useState<Live>({ kind: 'loading' });
  const demo = useMemo(() => (mode === 'demo' ? buildDemoDataset() : null), [mode]);
  useEffect(() => {
    const ctrl = new AbortController();
    fetchDataset(ctrl.signal)
      .then((data) => setLive({ kind: 'ok', data }))
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        setLive(e instanceof ApiUnavailable ? { kind: 'down', reason: e.message } : { kind: 'bad', reason: e instanceof Error ? e.message : 'unknown' });
      });
    return () => ctrl.abort();
  }, []);
  const why = (
    <>{economicsState().split ? 'Omega product fees are charged and collected on chain, and the 40/50/10 split and the $LOCK buyback and burn are live: once a fee is an hour old anyone can settle it into the split.' : 'Omega product fees are charged and collected on chain. The 40/50/10 split and the $LOCK buyback start when the buyback is connected (Launching soon), so nothing has been split, bought or burned yet.'} {omegaLaunchText('$OMEGA has not launched yet (it launches on Pons), so there are no eligible lockers.')} When fees exist, every receipt, settlement, purchase, burn, epoch and claim will print here from finalized blocks.</>
  );
  return (
    <div className="proof page page-top">
      <div className="kicker"><span className="micro">Nº 006 · Proof Machine</span><span className="micro muted">Real data only · demo is separate and labelled</span></div>
      <h1 className="display proof-title">Proof Machine</h1>
      <div className="proof-intro">
        <p className="lede">Lock $OMEGA, earn half of Omega’s product fees. Every fee Omega’s products take is split by contract: <b>50 %</b> goes to the people who lock $OMEGA on HoodLock, paid out every week once rewards start. <b>40 %</b> buys and burns $LOCK. <b>10 %</b> goes to the team. Click any part to see its records. <Link className="textlink" to="/token">About $OMEGA</Link></p>
        <div className="x-steps" role="radiogroup" aria-label="Data">
          <button type="button" className="chip" role="radio" aria-checked={mode === 'live'} onClick={() => setMode('live')}>Live API</button>
          <button type="button" className="chip" role="radio" aria-checked={mode === 'demo'} onClick={() => setMode('demo')}>Demo dataset</button>
        </div>
      </div>
      {mode === 'demo' && demo && (
        <div className="demo-frame">
          <p className="demo-banner"><span className="demo-stamp">Demo</span> Made-up data, isolated from the live API. No amount here happened. <button type="button" className="chip" onClick={() => setMode('live')}>Back to live</button></p>
          <Machine d={demo} />
        </div>
      )}
      {mode === 'live' && (
        <div className="live-frame" aria-live="polite">
          {live.kind === 'loading' && <p className="micro muted">Asking {API_URL} …</p>}
          {live.kind !== 'loading' && (
            <p className="api-state data">
              <span className="micro">{live.kind === 'ok' ? `API reachable · ${API_URL}` : 'API not reachable'}</span>{' '}
              {live.kind === 'down' && <>{apiDownText(live.reason, API_URL)} <span className="muted">({live.reason})</span></>}
              {live.kind === 'bad' && <>The API answered with data this page could not verify ({live.reason}). Nothing is shown rather than guessed.</>}
            </p>
          )}
          {(live.kind === 'down' || live.kind === 'bad' || (live.kind === 'ok' && isEmpty(live.data))) && (
            <EmptyState headingLevel={2} title="Nothing printed yet" body={why} action={<Button variant="outline" onClick={() => setMode('demo')}>See the press with demo data</Button>} />
          )}
          {live.kind === 'ok' && !isEmpty(live.data) && <Machine d={live.data} />}
        </div>
      )}
      <HoodLockFact />
      <LiveFeeTable />
      <section className="proof-method">
        <h2 className="title">Method</h2>
        <dl className="rows">
          <div><dt>Split</dt><dd>4000 / 5000 / 1000 basis points, cumulative floor per chain and asset; dust (0–2 base units) carried, never assigned. Same rule in RevenueRouter.sol and @omega/domain.</dd></div>
          <div><dt>Counted</dt><dd>Omega’s own service fees only. Never principal, TVL, deposits, gas, LP principal, third-party fees or $OMEGA trading.</dd></div>
          <div><dt>Data</dt><dd>Finalized blocks only. Amounts in raw units of each asset; different assets are never added together. No user-private identifiers.</dd></div>
          <div><dt>Verify</dt><dd>Every live transaction links to the Robinhood Chain explorer. <Link className="textlink" to="/products/rewards">Rewards product</Link> · <Link className="textlink" to="/trust">Trust</Link></dd></div>
        </dl>
      </section>
    </div>
  );
}
