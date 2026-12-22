/**
 * Home: requests from AI agents on the v2 agent wallets the watched address owns. Each can be approved or rejected:
 * that prepares one reviewed job (simulated from the owner); signing happens as for every job, after the review.
 * Hidden where the v2 agent wallet factory is not deployed, and when nothing is waiting.
 */
import { useState } from 'react';
import type { Job } from '@omega/domain';
import { send, ClientError } from '../lib/client.ts';
import { useLive, shortErr } from '../lib/state.tsx';
import { agentRequestsOffered, openAgentRequests, prepareAgentDecision, type AgentRequestView } from '../lib/agentRequests.ts';
import { Note, useNav } from '../parts.tsx';
import { short } from '../kit.tsx';

export function AgentRequests({ chainId, owner }: { chainId: number; owner: `0x${string}` }) {
  const offered = agentRequestsOffered(chainId);
  const [live, reload] = useLive(offered ? `agentreq:${chainId}:${owner.toLowerCase()}` : null, () => openAgentRequests(chainId, owner), 60_000);
  const nav = useNav();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  if (!offered || live.status !== 'ok' || live.data.length === 0) return null;
  const decide = async (r: AgentRequestView, d: 'approve' | 'reject') => {
    setBusy(`${r.proposal.hash}:${d}`);
    setMsg(null);
    try {
      const p = await prepareAgentDecision(owner, r, d);
      if (!p.ok) return setMsg(p.reason);
      const c = await send<{ job: Job }>('jobs.create', p.job);
      if (c.job.state !== 'review') await send('jobs.event', { jobId: c.job.id, event: { type: 'OPEN_REVIEW' } });
      reload();
      nav.go({ name: 'job', param: c.job.id });
    } catch (e) {
      setMsg(e instanceof ClientError ? e.message : shortErr(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <h2 className="g-group__title">Agent requests</h2>
      <div className="g-group" data-testid="agent-requests">
        {live.data.map((r) => (
          <div key={r.proposal.hash} className="g-cell" style={{ cursor: 'default', flexDirection: 'column', alignItems: 'stretch', gap: 6 }} data-testid="agent-request" data-hash={r.proposal.hash}>
            <span className="g-cell__t">
              <b>Request #{r.proposal.id.toString()} · wallet {short(r.wallet, 6)}</b>
              <small>From agent {short(r.proposal.agent, 6)} · open until {new Date(Number(r.proposal.expiresAt) * 1000).toLocaleString()}</small>
            </span>
            <ol style={{ margin: 0, paddingLeft: 18 }}>
              {r.words.map((w, k) => (
                <li key={k} className="x-fine">{w}</li>
              ))}
            </ol>
            {r.warnings.length ? (
              <div className="x-fine" role="alert" style={{ color: 'var(--om-danger, #b42318)' }} data-testid="agent-request-warning">
                {r.warnings.map((w, k) => (
                  <p key={k} style={{ margin: 0 }}>{w}</p>
                ))}
              </div>
            ) : null}
            {r.outflow.length ? <small className="x-fine">Leaves the agent wallet: {r.outflow.join(', ')}. Above the agent’s limits: only you can let it through.</small> : null}
            <div className="x-actions x-actions--row x-actions--inline">
              <button type="button" className="om-btn om-btn--ink om-btn--sm" disabled={busy !== null} onClick={() => void decide(r, 'approve')} data-testid="agent-request-approve">
                {busy === `${r.proposal.hash}:approve` ? 'Checking…' : 'Review approve'}
              </button>
              <button type="button" className="om-btn om-btn--outline om-btn--sm" disabled={busy !== null} onClick={() => void decide(r, 'reject')} data-testid="agent-request-reject">
                {busy === `${r.proposal.hash}:reject` ? 'Checking…' : 'Review reject'}
              </button>
            </div>
          </div>
        ))}
      </div>
      {msg ? <Note tone="signal">{msg}</Note> : null}
    </>
  );
}
