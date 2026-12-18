/**
 * /review/:jobId — deep link carrying only a non-sensitive job id. Nothing from the URL is trusted: the job is
 * looked up locally, chain status is re-read, and an unsigned review is never signed from here — the flow is
 * re-derived (fresh quote / fresh build) and reviewed again.
 */
import { EmptyState, Receipt, Row, RuledList, Stamp, Button } from '@omega/design';
import { explorerTxUrl, txFinality } from '@omega/chain';
import { maskAddress } from '@omega/crypto';
import { PageHeader, Section, Link, ExtLink, Note, fmtDate, QueryView } from '../app/ui.tsx';
import { useJobs, useSettings } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { jobs } from '../jobs/jobStore.ts';
import { navigate } from '../lib/router.ts';
import { chainLabel } from '../wallet/walletController.ts';

const ID_RE = /^job_[A-Za-z0-9_-]{4,40}$/;

export default function Review({ params }: { params: Record<string, string> }) {
  const id = params.jobId ?? '';
  const all = useJobs();
  const s = useSettings();
  const valid = ID_RE.test(id);
  const rec = valid ? all.find((j) => j.job.id === id) : undefined;
  const h = rec?.job.txHash ?? rec?.job.sourceTxHash;
  const chainStatus = useQuery(h && rec ? `tx:${rec.job.material.chainId}:${h}` : null, async () => {
    const f = await txFinality(readClient(rec!.job.material.chainId), h as `0x${string}`);
    return { data: f, source: readClient(rec!.job.material.chainId).provider, ...(f.blockNumber !== undefined ? { block: f.blockNumber } : {}) };
  }, { refetchMs: 10_000, timeoutMs: 10_000 });
  const mask = (a: string) => (s.revealAddresses ? a : maskAddress(a));

  if (!valid || !rec) {
    return (
      <div className="w-page">
        <PageHeader kicker="Check · Review link" title="Review" />
        <EmptyState
          title={valid ? 'We can’t find this on this device' : 'This link doesn’t work'}
          body={valid ? 'Review links only work on the device where you started. Your history is kept on this device and never uploaded.' : 'A review link should look like /review/job_ab12…. Anything else is ignored.'}
          action={<Link to="/activity" className="om-btn om-btn--outline">Open Activity</Link>}
        />
      </div>
    );
  }
  const st = rec.job.state;
  const unsigned = ['draft', 'validating', 'quoted', 'simulated', 'review', 'authorizing'].includes(st);
  const url = h ? explorerTxUrl(rec.job.material.chainId, h) : undefined;
  return (
    <div className="w-page">
      <PageHeader kicker={`Check · Review link · ${rec.job.kind}`} title={rec.meta.title} stamps={<Stamp kind={st === 'finalized' ? 'final' : unsigned ? 'pending' : st === 'failed' ? 'unknown' : 'pending'} detail={st} />} lede="Where this transaction stands. We check everything fresh; a link never carries a transaction, a price or a signature." />
      <div className="w-split">
        <Section n="01" title="What you started">
          <Receipt title={`Saved on this device · ${rec.job.id}`} pending={st !== 'finalized'}>
            <RuledList>
              <Row label="Type" value={rec.job.kind} />
              <Row label="Chain" value={chainLabel(rec.job.material.chainId)} />
              <Row label="From" value={mask(rec.job.material.from)} />
              <Row label="To" value={mask(rec.job.material.to)} />
              {rec.job.material.recipient ? <Row label="Recipient" value={mask(rec.job.material.recipient)} /> : null}
              <Row label="Asset" value={rec.job.material.assetId} />
              <Row label="Amount (smallest units)" value={rec.job.material.amountRaw} />
              {rec.meta.summary ? <Row label="Summary" value={rec.meta.summary} data={false} /> : null}
              <Row label="Created" value={fmtDate(rec.job.createdAt)} />
              <Row label="Updated" value={fmtDate(rec.job.updatedAt)} />
            </RuledList>
          </Receipt>
          <details>
            <summary className="om-micro">History ({rec.job.history.length})</summary>
            <ol className="w-steps">
              {rec.job.history.map((x, i) => (
                <li key={i} className="w-step is-done">
                  <span className="w-step__n">{i + 1}</span>
                  <div>
                    <p className="w-step__t">
                      {x.from} → {x.to}
                    </p>
                    <p className="w-step__d om-data">
                      {x.event} · {fmtDate(x.at)}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </details>
        </Section>
        <Section n="02" title={unsigned ? 'Check again' : 'Status on the network'}>
          {unsigned ? (
            <div className="w-stack">
              <Note k="Not approved">
                You never approved this, so nothing was sent. To continue, we get a fresh price and you check it again. This old one is cancelled.
              </Note>
              <div className="w-row">
                <Button
                  variant="ink"
                  arrow
                  onClick={() => {
                    if (st !== 'authorizing') jobs().dispatch(rec.job.id, { type: 'CANCEL' });
                    navigate(rec.meta.route);
                  }}
                >
                  Start again with a fresh price
                </Button>
              </div>
              {st === 'authorizing' ? <Note k="Wallet" tone="warn">Your wallet may still be asking you to approve. Check your wallet before starting again.</Note> : null}
            </div>
          ) : h ? (
            <QueryView q={chainStatus} label="transaction status">
              {(f) => (
                <RuledList>
                  <Row label="Transaction" value={url ? <ExtLink href={url}>{h}</ExtLink> : h} />
                  <Row label="Network says" value={f.status === 'finalized' ? 'Confirmed' : f.status === 'not_found' ? 'Not found' : f.status === 'pending' ? 'Waiting to confirm' : 'In a block, waiting to confirm'} end={<Stamp kind={f.status === 'finalized' ? 'final' : f.status === 'not_found' ? 'unknown' : 'pending'} size="sm" />} />
                  {f.blockNumber !== undefined ? <Row label="Block" value={f.blockNumber.toString()} /> : null}
                  <Row label="Source" value={chainStatus.source ?? 'unknown'} />
                </RuledList>
              )}
            </QueryView>
          ) : (
            <Note k="Status">No transaction ID was saved for this.</Note>
          )}
        </Section>
      </div>
    </div>
  );
}
