import { economicsState, omegaToken } from '@omega/domain';
import { BarChart, Button, EmptyState, Receipt, Row, RuledList, Stamp } from '@omega/design';
import { explorerTxUrl } from '@omega/chain';
import { PageHeader, Section, FeatureStamp, FeatureStatus, Note, QueryView, ExtLink, shortHex, fmtDate } from '../app/ui.tsx';
import { useSettings, useView } from '../app/hooks.ts';
import { teamAccess } from '../app/adminAccess.ts';
import { useQuery } from '../data/queryCache.ts';
import { apiClient, envChainId } from '../data/clients.ts';
import { FeeSchedule } from '../components/FeeSchedule.tsx';
import { navigate } from '../lib/router.ts';
import { contractRegistry, datasetJson, exportFileName, fetchApiExtras, flowBranches, fmt, isEmptyLive, loadLive, probeApi, receiptsCsv, type ApiAvailability, type PeriodId, type TransparencyData } from '../flows/transparency.ts';

interface LiveResult {
  availability: ApiAvailability;
  data: TransparencyData | null;
  extras: Awaited<ReturnType<typeof fetchApiExtras>> | null;
}

function save(text: string, name: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export default function Transparency() {
  const s = useSettings();
  const team = teamAccess(useView());
  // Owner 2026-12-18: no period picker and no demo switch on this page; always live, all time.
  const period: PeriodId = 'all';
  const live = useQuery<LiveResult>(`api:transparency:${s.apiBaseUrl}:${period}`, async () => {
    const api = apiClient();
    const availability = await probeApi(api);
    if (availability.state !== 'available') return { data: { availability, data: null, extras: null }, source: s.apiBaseUrl };
    const [data, extras] = await Promise.all([loadLive(api, s.apiBaseUrl, period), fetchApiExtras(s.apiBaseUrl)]);
    return { data: { availability, data, extras }, source: s.apiBaseUrl, block: BigInt(data.meta.finalizedBlock) };
  }, { timeoutMs: 10_000, maxAgeMs: 60_000 });

  return (
    <div className="w-page">
      <PageHeader
        kicker="Proof · 10 · no wallet needed"
        title="Transparency"
        stamps={
          <FeatureStatus ids={['transparency', 'revenue-split', 'buyback-burn']} what={economicsState().split ? { Live: 'fee records, split and buyback' } : { Live: 'fee records', 'Launching soon': 'split and buyback' }} />
        }
        lede="Where Omega’s fees go: 50% to $OMEGA lockers, 40% buys and burns $LOCK, 10% to the team."
      />
        <QueryView q={live} label="transparency API" rows={5}>
          {(r) =>
            // Owner 2026-12-18: no "Numbers not available" box; the section stays empty until the API answers.
            r.availability.state !== 'available' ? null : <Explorer d={r.data!} extras={r.extras} />
          }
        </QueryView>
      <Section n="07" title="Fees" id="fees" aside={<FeatureStamp id="governed-fees" />}>
        <FeeSchedule chainId={envChainId(s.environment)} />
        {team ? <p className="w-fresh">
          Omega multisig signers:{' '}
          <Button variant="quiet" size="sm" onClick={() => navigate('/fees')} data-testid="open-fee-admin">
            prepare a fee change
          </Button>
        </p> : null}
      </Section>
    </div>
  );
}

function provenanceLine(d: TransparencyData): string {
  const p = d.summary.provenance;
  return `${d.mode === 'demo' ? 'Practice numbers' : d.source} · blocks ${p.fromBlock}–${p.toBlock} · confirmed up to ${p.finalizedBlock} · made ${fmtDate(Date.parse(p.generatedAt))}`;
}

function Explorer({ d, extras }: { d: TransparencyData; extras: LiveResult['extras'] }) {
  const isDemo = d.mode === 'demo';
  const empty = !isDemo && isEmptyLive(d);
  const registry = extras?.contracts;
  return (
    <>
      <p className="w-fresh" data-testid="provenance">
        {provenanceLine(d)} · {d.meta.indexerLagBlocks} blocks behind
      </p>
      <Section n="01" title="Where the money goes · 40 / 50 / 10" aside={<span className="om-micro">{isDemo ? 'DEMO' : 'Confirmed only'}</span>}>
        {d.summary.byAsset.length === 0 ? (
          <EmptyState title="No money made yet" body={economicsState().split ? 'No confirmed fee records in this view yet. Omega product fees are charged, collected and split 40/50/10 on chain; anyone can settle a fee once it is an hour old. Only real, confirmed payments will ever show here.' : 'No confirmed fee records in this view yet. Omega product fees are charged and collected on chain; the 40/50/10 split starts when the $LOCK buyback is connected. Only real, confirmed payments will ever show here.'} />
        ) : (
          d.summary.byAsset.map((a) => (
            <div key={a.asset.symbol} className="w-stack">
              <div className="w-flow" aria-label={`Revenue flow for ${a.asset.symbol}`}>
                <div className="w-flow__src">
                  <span>
                    <span className="om-micro">Realized (settled) · {a.asset.symbol}</span>
                    <span className="om-figure" style={{ display: 'block' }}>
                      {fmt(a.realized, a.asset.decimals)}
                    </span>
                  </span>
                  <span className="w-fresh">
                    Pending, not split: {fmt(a.pending, a.asset.decimals)} {a.asset.symbol}
                  </span>
                  {isDemo ? <Stamp kind="demo" size="sm" /> : null}
                </div>
                <div className="w-flow__branches">
                  {flowBranches(a)
                    .filter((b) => b.id !== 'dust')
                    .map((b) => (
                      <div key={b.id} className="w-flow__b">
                        <span className="w-flow__bps">{b.bps! / 100}%</span> <span className="om-micro">{b.label}</span>
                        <span className="om-figure">{fmt(b.amount, a.asset.decimals)}</span>
                        <span className="w-fresh">{b.purpose}</span>
                      </div>
                    ))}
                </div>
                <p className="w-flow__dust">
                  Leftover from rounding: {fmt(a.allocated.dust, a.asset.decimals)} {a.asset.symbol} · hoodlock + lockers + team + dust = realized ({fmt(a.allocated.hoodlock + a.allocated.lockers + a.allocated.team + a.allocated.dust, a.asset.decimals)})
                </p>
              </div>
              <BarChart
                title={`Revenue by product · ${a.asset.symbol}`}
                unit={a.asset.symbol}
                bars={a.byProduct.map((p) => ({ label: p.product, value: Number(fmt(p.amount, a.asset.decimals).replace(/,/g, '')), style: 'ink' as const }))}
                source={isDemo ? 'Demo dataset' : `${d.source}/v1/revenue/summary`}
                freshness={`Blocks ${d.summary.provenance.fromBlock}–${d.summary.provenance.toBlock} · generated ${fmtDate(Date.parse(d.summary.provenance.generatedAt))}`}
                demo={isDemo}
              />
            </div>
          ))
        )}
        <details open={d.receipts.length > 0 && d.receipts.length < 8}>
          <summary className="om-micro">Payments received ({d.receipts.length})</summary>
          {d.receipts.length === 0 ? (
            <p className="w-fresh">No receipts.</p>
          ) : (
            <div className="w-table-wrap">
              <table className="w-table">
                <thead>
                  <tr>
                    <th>Receipt</th>
                    <th>Product</th>
                    <th className="num">Amount</th>
                    <th>Status</th>
                    <th>Block</th>
                    <th>Tx</th>
                  </tr>
                </thead>
                <tbody>
                  {d.receipts.map((r) => (
                    <tr key={r.receiptId}>
                      <td className="data">{r.receiptId}</td>
                      <td>{r.sourceProduct}</td>
                      <td className="num">
                        {fmt(r.asset.amount, r.asset.decimals)} {r.asset.symbol}
                      </td>
                      <td>
                        <Stamp kind={isDemo ? 'demo' : r.status === 'settled' ? 'final' : 'pending'} size="sm" detail={r.status} />
                      </td>
                      <td className="data">{r.block}</td>
                      <td className="data">{isDemo ? `${shortHex(r.txHash, 4)} (demo)` : <ExtLink href={explorerTxUrl(r.chainId, r.txHash) ?? '#'}>{shortHex(r.txHash, 4)}</ExtLink>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      </Section>
      <div className="w-split">
        <Section n="02" title="$LOCK bought and burned" aside={<FeatureStamp id="buyback-burn" />}>
          {d.buybacks.length === 0 && !(extras?.burns?.items.length) ? (
            <EmptyState title="Nothing bought or burned yet" body={economicsState().buyback ? 'No confirmed $LOCK purchase or burn in this view yet. The buyback runs on the Uniswap v3 LOCK/WETH pool; each burn will show here with its transaction.' : 'The $LOCK buyback is not connected yet, so nothing has been bought or burned. Each burn will show here with its transaction.'} />
          ) : (
            <RuledList>
              {d.buybacks.map((b) => (
                <Row key={b.id} label={b.id} value={`Reserved ${fmt(b.reserved.amount, b.reserved.decimals)} ${b.reserved.symbol}`} hint={` · purchased ${b.purchased ? fmt(b.purchased.amount, b.purchased.decimals) : 'nothing'} · burn ${b.burn.status}`} end={<Stamp kind={isDemo ? 'demo' : b.burn.status === 'burned' ? 'final' : 'pending'} size="sm" />} />
              ))}
            </RuledList>
          )}
        </Section>
        <Section n="03" title="Weekly payouts" aside={<FeatureStamp id="weekly-rewards" />}>
          {d.epochs.length === 0 ? (
            <EmptyState title="No payouts yet" body={`Lock $OMEGA on HoodLock, earn half of Omega’s product fees, paid out every week once rewards start. ${omegaToken() ? 'Weekly rewards start once the rewards plan is signed.' : 'That can’t start yet: $OMEGA has not launched and the rewards plan is not signed yet.'}`} />
          ) : (
            <table className="w-table">
              <thead>
                <tr>
                  <th>Epoch</th>
                  <th>Window (UTC)</th>
                  <th>Status</th>
                  <th className="num">Allocation</th>
                </tr>
              </thead>
              <tbody>
                {d.epochs.map((e) => (
                  <tr key={e.epoch}>
                    <td className="data">{e.epoch}</td>
                    <td className="data">
                      {e.startsAt.slice(0, 10)} → {e.endsAt.slice(0, 10)}
                    </td>
                    <td>{isDemo ? <Stamp kind="demo" size="sm" detail={e.status} /> : e.status}</td>
                    <td className="num">{e.allocation ? `${fmt(e.allocation.amount, e.allocation.decimals)} ${e.allocation.symbol}` : 'n/a'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
      </div>
      <Section n="04" title="What the team was paid">
        {extras?.teamLedger?.items.length ? (
          <pre className="w-pre">{JSON.stringify(extras.teamLedger.items, null, 2)}</pre>
        ) : (
          <EmptyState title="No team payments" body={extras?.teamLedger?.note ?? 'Every payment from the team’s 10% share will be listed here: amount, token, transaction and where it went. Nothing has been paid because nothing has been earned.'} />
        )}
      </Section>
      <Section n="05" title="Omega’s contracts" aside={<span className="om-micro">{registry ? 'Omega API /v1/contracts' : 'Built-in list (server not reachable)'}</span>}>
        <div className="w-table-wrap">
          <table className="w-table">
            <thead>
              <tr>
                <th>Contract</th>
                <th>Chain</th>
                <th>Address</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(registry ?? contractRegistry().map((r) => ({ name: r.name, chainId: r.chainId, address: r.address, status: r.status }))).map((r) => (
                <tr key={`${r.chainId}-${r.name}`}>
                  <td>{r.name}</td>
                  <td className="data">{r.chainId}</td>
                  <td className="data">{r.address ?? 'n/a'}</td>
                  <td>{/not deployed/i.test(r.status) ? <span className="om-stamp om-stamp--sm w-state w-state--launching">Launching soon</span> : r.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Section n="06" title="Export">
        <div className="w-row">
          <Button variant="outline" size="sm" onClick={() => save(receiptsCsv(d), exportFileName(d, 'csv'), 'text/csv')}>
            Receipts CSV
          </Button>
          <Button variant="outline" size="sm" onClick={() => save(datasetJson(d), exportFileName(d, 'json'), 'application/json')}>
            Full dataset JSON
          </Button>
          <span className="w-fresh">{isDemo ? 'Exports are marked DEMO in the file name and content.' : 'Each file says where the numbers came from and when.'}</span>
        </div>
      </Section>
    </>
  );
}
