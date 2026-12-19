/**
 * HoodLock actions on the Rewards & proof screen (R-141): lock, extend, withdraw for the watched address. Each action
 * prepares one reviewed job (exact approval first when needed); the user's own wallet signs on the Omega web app.
 */
import { useState } from 'react';
import { AmountInput, Button, Field } from '@omega/design';
import type { Job } from '@omega/domain';
import type { HoodLock } from '@omega/chain';
import { send, ClientError } from '../lib/client.ts';
import { tokensFor } from '../lib/chain.ts';
import { prepareExtend, prepareLock, prepareWithdraw, type HlToken, type Prepared } from '../lib/hoodlock.ts';
import { shortErr } from '../lib/state.tsx';
import { Note, useNav } from '../parts.tsx';
import { TokenMark } from '../tokens.tsx';

const toInput = (s: number) => {
  const d = new Date(s * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromInput = (v: string): bigint | null => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : null;
};

function parseAmount(text: string, decimals: number): bigint | null {
  const [i = '0', f = ''] = text.trim().split('.');
  if (!/^\d+$/.test(i) || !/^\d*$/.test(f) || f.length > decimals) return null;
  const v = BigInt(i) * 10n ** BigInt(decimals) + BigInt((f || '0').padEnd(decimals, '0').slice(0, decimals));
  return v > 0n ? v : null;
}

function useCreate() {
  const nav = useNav();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'signal' | 'plain'; text: string } | null>(null);
  const run = async (f: () => Promise<Prepared>) => {
    setBusy(true);
    setMsg(null);
    try {
      const p = await f();
      if (!p.ok) return setMsg({ tone: 'signal', text: p.reason });
      if (p.feeJob) {
        // Never charge the Omega fee twice for the same lock: reuse a fee job with the same exact transfer that is
        // still open, on its way or already paid in the last 2 hours (only failed/rejected/dropped ones are retried).
        const fm = p.feeJob.material;
        const DEAD = new Set(['failed', 'rejected', 'dropped', 'replaced']);
        const listed = await send<{ job: Job }[]>('jobs.list', {});
        const prior = listed
          .map((x) => x.job)
          .find((j) => !DEAD.has(j.state) && j.createdAt > Date.now() - 2 * 3_600_000 && j.material.chainId === fm.chainId && j.material.from.toLowerCase() === fm.from.toLowerCase() && j.material.to.toLowerCase() === fm.to.toLowerCase() && j.material.calldataHash === fm.calldataHash);
        if (!prior) {
          const fr = await send<{ job: Job }>('jobs.create', p.feeJob);
          if (fr.job.state !== 'review') await send('jobs.event', { jobId: fr.job.id, event: { type: 'OPEN_REVIEW' } });
        }
      }
      const r = await send<{ job: Job }>('jobs.create', p.job);
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      if (p.note) setMsg({ tone: 'plain', text: p.note });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setMsg({ tone: 'signal', text: e instanceof ClientError ? e.message : shortErr(e) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, run };
}

export function LockPanel({ chainId, owner }: { chainId: number; owner: `0x${string}` }) {
  const tokens = tokensFor(chainId).filter((t) => t.address !== 'native');
  const [tid, setTid] = useState(tokens[0]?.id ?? '');
  const [text, setText] = useState('');
  const [unlock, setUnlock] = useState(() => toInput(Math.floor(Date.now() / 1000) + 30 * 86_400));
  const { busy, msg, run } = useCreate();
  const t = tokens.find((x) => x.id === tid);
  const amount = t ? parseAmount(text, t.decimals) : null;
  const when = fromInput(unlock);
  if (!t) return <Note tone="dotted">No verified token to lock on this network.</Note>;
  const token: HlToken = { address: t.address as `0x${string}`, symbol: t.symbol, decimals: t.decimals };
  return (
    <div className="x-hl" data-testid="hl-lock-panel">
      <div className="x-slip" role="radiogroup" aria-label="Token to lock">
        <span className="x-micro">Token</span>
        {tokens.map((x) => (
          <button key={x.id} type="button" role="radio" aria-checked={tid === x.id} className="x-seg x-seg--tok" onClick={() => setTid(x.id)} title={x.address}>
            <TokenMark chainId={chainId} address={x.address} symbol={x.symbol} name={x.name} size={18} />
            {x.symbol}
          </button>
        ))}
      </div>
      <span className="x-tok__full om-data" data-testid="hl-lock-address">{t.symbol} contract {t.address}</span>
      <AmountInput label="Amount to lock" value={text} onChange={(v) => setText(v)} decimals={t.decimals} symbol={t.symbol} symbolIcon={<TokenMark chainId={chainId} address={t.address} symbol={t.symbol} name={t.name} size={22} />} />
      <Field label="Unlock (local time)" hint={when !== null ? `${new Date(Number(when) * 1000).toISOString().replace('.000Z', ' UTC')} · nobody can take the tokens out before this, not even you` : 'Pick a date and time'}>
        {(p) => <input {...p} type="datetime-local" className="om-input" value={unlock} onChange={(e) => setUnlock(e.target.value)} />}
      </Field>
      <Button variant="ink" size="sm" disabled={busy || amount === null || when === null} onClick={() => void run(() => prepareLock(chainId, owner, token, amount!, when!))}>
        {busy ? 'Checking HoodLock…' : 'Review lock'}
      </Button>
      {msg ? <Note tone={msg.tone}>{msg.text}</Note> : null}
      <Note tone="dotted">Omega only asks for permission to spend the exact amount. HoodLock charges its own small ETH fee per lock (shown before you sign). A new lock also carries the Omega fee, read live from Omega's fee table and shown on the review. After the review you choose how to sign: your Omega wallet, or your own wallet on the Omega website.</Note>
    </div>
  );
}

export function LockRowActions({ chainId, owner, lock, token }: { chainId: number; owner: `0x${string}`; lock: HoodLock; token: HlToken }) {
  const [open, setOpen] = useState(false);
  const [unlock, setUnlock] = useState(() => toInput(Number(lock.unlockTime) + 30 * 86_400));
  const { busy, msg, run } = useCreate();
  const unlocked = BigInt(Math.floor(Date.now() / 1000)) >= lock.unlockTime;
  const when = fromInput(unlock);
  return (
    <div className="x-hl">
      <div className="x-actions x-actions--row x-actions--inline">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen((x) => !x)} aria-expanded={open}>
          Extend #{lock.id.toString()}
        </Button>
        {unlocked ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => prepareWithdraw(chainId, owner, lock.id, token))}>
            Withdraw #{lock.id.toString()}
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="x-hl">
          <Field label="New unlock (local time)" error={when !== null && when <= lock.unlockTime ? 'Pick a later time. A lock can only be made longer, never shorter.' : undefined}>
            {(p) => <input {...p} type="datetime-local" className="om-input" value={unlock} onChange={(e) => setUnlock(e.target.value)} />}
          </Field>
          <Button variant="ink" size="sm" disabled={busy || when === null || when <= lock.unlockTime} onClick={() => void run(() => prepareExtend(chainId, owner, lock.id, token, when!))}>
            Review extension
          </Button>
        </div>
      ) : null}
      {msg ? <Note tone={msg.tone}>{msg.text}</Note> : null}
    </div>
  );
}
