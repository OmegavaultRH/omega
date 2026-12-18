import { useState } from 'react';
import { Button, Dialog, EmptyState, ErrorState, useFeedback } from '@omega/design';
import { explorerTxUrl } from '@omega/chain';
import { maskAddress } from '@omega/crypto';
import { POST_SUBMISSION_STATES, TERMINAL_STATES } from '@omega/domain';
import { PageHeader, Link, Note, JOB_STATE_WORD } from '../app/ui.tsx';
import { useJobs, useSettings } from '../app/hooks.ts';
import { jobs, isPending, type StoredJob } from '../jobs/jobStore.ts';
import { navigate } from '../lib/router.ts';
import { chainLabel } from '../wallet/walletController.ts';
import { AssetIcon } from '../components/TokenPicture.tsx';
import { NOTE_WORD, noteTitle, toneOf } from '../glass/ShellParts.tsx';
import './activity.css';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'flight', label: 'On its way' },
  { id: 'attention', label: 'Needs you' },
  { id: 'done', label: 'Finished' },
] as const;
type FilterId = (typeof FILTERS)[number]['id'];

const attention = (j: StoredJob) => j.meta.interrupted || j.job.state === 'failed' || j.job.state === 'claim_required' || j.job.state === 'unknown';
const inFilter = (f: FilterId, j: StoredJob) =>
  f === 'all' ? true : f === 'flight' ? isPending(j.job) || j.job.state === 'authorizing' : f === 'attention' ? attention(j) : TERMINAL_STATES.has(j.job.state) || j.job.state === 'confirming';

/** Removable from this device: anything not sent yet, and anything that has finished. Transfers still on their way stay. */
const removable = (j: StoredJob) => !POST_SUBMISSION_STATES.has(j.job.state) || TERMINAL_STATES.has(j.job.state);

const DAY = 86_400_000;
const startOfDay = (ms: number) => new Date(new Date(ms).toDateString()).getTime();
function dayLabel(ms: number, now = Date.now()): string {
  const d = startOfDay(ms);
  const today = startOfDay(now);
  if (d === today) return 'Today';
  if (d === today - DAY) return 'Yesterday';
  return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(new Date(ms).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}
const timeText = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** Jobs grouped by the day they last changed, newest first. */
function byDay(list: readonly StoredJob[]): { label: string; items: StoredJob[] }[] {
  const out: { label: string; items: StoredJob[] }[] = [];
  for (const j of [...list].sort((a, b) => b.job.updatedAt - a.job.updatedAt)) {
    const label = dayLabel(j.job.updatedAt);
    const g = out[out.length - 1];
    if (g && g.label === label) g.items.push(j);
    else out.push({ label, items: [j] });
  }
  return out;
}

export default function Activity() {
  const all = useJobs();
  const s = useSettings();
  const [filter, setFilter] = useState<FilterId>('all');
  const store = jobs();
  const list = all.filter((j) => inFilter(filter, j));
  const [confirmClear, setConfirmClear] = useState(false);
  const { toast } = useFeedback();
  const clearable = all.filter(removable);
  const kept = all.length - clearable.length;
  const clear = () => {
    for (const j of clearable) store.remove(j.job.id);
    setConfirmClear(false);
    toast({ title: 'History cleared', body: kept ? `${kept} transfer(s) still on their way are kept until they finish.` : 'Your activity on this device is empty.' });
  };
  const mask = (a: string) => (s.revealAddresses ? a : maskAddress(a));

  const row = (j: StoredJob) => {
    const st = j.job.state;
    const tone = toneOf(st);
    const h = j.job.txHash ?? j.job.sourceTxHash;
    const url = h ? explorerTxUrl(j.job.material.chainId, h) : undefined;
    const word = NOTE_WORD[st] ?? JOB_STATE_WORD[st] ?? st.replace(/_/g, ' ');
    const canRestart = TERMINAL_STATES.has(st) && !POST_SUBMISSION_STATES.has(st);
    const canRemove = removable(j);
    const toks = j.meta.tokens ?? [];
    const problem = j.job.error?.message ?? j.meta.endedReason ?? (j.meta.interrupted ? 'Stopped halfway. Nothing was re-sent.' : undefined);
    return (
      <li key={j.job.id} className={`w-act is-${tone}`} data-testid="job-row">
        <span className="w-act__pic" aria-hidden="true">
          {toks.length ? (
            <span className={`w-act__toks${toks.length > 1 ? ' is-pair' : ''}`} data-testid="job-tokens">
              {toks.slice(0, 2).map((t) => (
                <AssetIcon key={`${t.chainId}:${t.address}`} asset={t} size={toks.length > 1 ? 30 : 38} />
              ))}
            </span>
          ) : (
            <span className="w-act__mono">{noteTitle(j.meta.title).slice(0, 1)}</span>
          )}
          <span className="w-act__dot" />
        </span>
        <div className="w-act__main">
          <Link to={`/review/${j.job.id}`} className="w-act__title">
            {noteTitle(j.meta.title)}
          </Link>
          <p className="w-act__sub">
            {j.meta.summary ?? `From ${mask(j.job.material.from)} to ${mask(j.job.material.to)}`}
            {j.job.material.chainId !== 4663 ? <span> · {chainLabel(j.job.material.chainId)}</span> : null}
            {j.meta.environment === 'local' ? <span> · test network</span> : null}
          </p>
          {problem && tone !== 'done' ? <p className="w-act__problem">{problem}</p> : null}
          {url || canRestart || canRemove ? (
            <div className="w-act__links">
              {url ? (
                <a href={url} target="_blank" rel="noreferrer noopener">
                  Explorer ↗
                </a>
              ) : null}
              {canRestart ? (
                <button type="button" onClick={() => navigate(j.meta.route)}>
                  Start again
                </button>
              ) : null}
              {canRemove ? (
                <button type="button" onClick={() => store.remove(j.job.id)} aria-label={`Remove ${j.meta.title} from this device`}>
                  Remove
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="w-act__side">
          <span className="w-act__word">{word}</span>
          <time className="w-act__time" dateTime={new Date(j.job.updatedAt).toISOString()}>
            {timeText(j.job.updatedAt)}
          </time>
        </div>
      </li>
    );
  };

  return (
    <div className="w-page">
      <PageHeader kicker="Check" title="Activity" lede="Everything you sent from this device, newest first." />
      {store.restoreReport.rejected > 0 ? <Note k="Storage" tone="warn">{store.restoreReport.rejected} saved item(s) were damaged and had to be removed.</Note> : null}
      {store.restoreReport.interrupted > 0 ? <ErrorState code="interrupted" onAction={(a) => (a === 'checkStatus' ? setFilter('attention') : undefined)} detail={`${store.restoreReport.interrupted} job(s) were waiting for the wallet when the page closed. Nothing was re-sent.`} /> : null}

      <div className="w-acts">
        <div className="w-acts__top">
        <div className="w-acts__bar" role="group" aria-label="Show">
          {FILTERS.map((f) => {
            const n = all.filter((j) => inFilter(f.id, j)).length;
            return (
              <button key={f.id} type="button" className="w-acts__tab" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
                {n ? <span className={`w-acts__n${f.id === 'attention' ? ' is-warn' : ''}`}>{n}</span> : null}
              </button>
            );
          })}
        </div>
          {clearable.length ? (
            <button type="button" className="w-acts__clear" onClick={() => setConfirmClear(true)} data-testid="activity-clear-history">
              Clear history
            </button>
          ) : null}
        </div>

        {list.length === 0 ? (
          <EmptyState
            title={all.length ? 'Nothing here' : 'No transactions yet'}
            body={all.length ? 'Try another filter.' : 'When you swap, bridge or send, it shows up here.'}
            action={all.length ? undefined : <Link to="/swap" className="om-btn om-btn--outline">Make a swap</Link>}
          />
        ) : (
          byDay(list).map((g) => (
            <section key={g.label} className="w-acts__day" aria-label={g.label}>
              <h2 className="w-acts__h">{g.label}</h2>
              <ul className="w-acts__list">{g.items.map(row)}</ul>
            </section>
          ))
        )}
      </div>

      <Dialog open={confirmClear} onClose={() => setConfirmClear(false)} title="Clear history?">
        <div className="w-stack">
          <p>
            This removes {clearable.length} item{clearable.length === 1 ? '' : 's'} from the list on this device. Nothing changes on chain, and every transaction stays on the explorer.
            {kept ? ` ${kept} transfer${kept === 1 ? '' : 's'} still on ${kept === 1 ? 'its' : 'their'} way ${kept === 1 ? 'is' : 'are'} kept until finished.` : ''}
          </p>
          <div className="w-row">
            <Button variant="ink" onClick={clear} data-testid="activity-clear-confirm">
              Clear history
            </Button>
            <Button variant="quiet" onClick={() => setConfirmClear(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
