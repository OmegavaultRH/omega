import { useState } from 'react';
import { Button, EmptyState } from '@omega/design';
import { formatUnits } from '@omega/domain';
import { PageHeader, Section, FeatureStamp, FeatureStatus, Note, QueryView, fmtDate } from '../app/ui.tsx';
import { useView, useJobs } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { apiClient, readClient } from '../data/clients.ts';
import { readClaimable, claimCall, type ClaimableReward } from '../flows/rewardClaims.ts';
import { openReview } from '../flows/execute.ts';
import { txMaterial } from '../flows/vault.ts';
import type { BuiltTx } from '../flows/swap.ts';
import { TxFlow } from '../components/TxFlow.tsx';
import { TOKENS_4663 } from '../flows/tokens.ts';
import type { Material } from '@omega/domain';
import { readLocks, type LocksRead } from '../flows/rewards.ts';
import { planLock } from '../flows/hoodlock.ts';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';
import { jobs } from '../jobs/jobStore.ts';
import { OMEGA_TOKEN_TEXT, economicsState, omegaToken } from '@omega/domain';
import { HoodLockReview, LockActions, LockForm, openPlan, useLocksRefreshOnInclusion, type ActivePlan } from '../components/HoodLockActions.tsx';
import { TokenChip } from '../components/TokenPicture.tsx';

const CHAIN = 4663;

export default function Rewards() {
  const v = useView();
  const q = useQuery<LocksRead>(v.account ? `wallet:hoodlock:${CHAIN}:${v.account}` : null, () => readLocks(readClient(CHAIN), v.account!), { timeoutMs: 30_000, maxAgeMs: 60_000 });
  const [active, setActive] = useState<ActivePlan | null>(null);
  const [replanErr, setReplanErr] = useState<string | null>(null);
  const allJobs = useJobs();
  useLocksRefreshOnInclusion(v.account);
  const pendingHl = allJobs.filter((j) => j.job.kind.startsWith('hoodlock_') && (j.job.state === 'submitted' || j.job.state === 'confirming'));
  const replan = async () => {
    if (!active || active.plan.action !== 'lock' || !v.account) return;
    setReplanErr(null);
    try {
      const t = active.plan.terms;
      const next = await planLock(readClient(CHAIN), v.account, active.plan.token, t.amount!, t.unlockTime, Date.now(), { omegaFeeAlreadyPaid: !!active.plan.omegaFee || /already paid/.test(active.plan.omegaFeeText) });
      // The old lock review was built before the approval; retire it so only the re-simulated one can be signed.
      const old = active.jobIds[active.jobIds.length - 1]!;
      if (jobs().get(old)?.job.state === 'review') jobs().dispatch(old, { type: 'CANCEL' });
      setActive(openPlan(next, v.env));
    } catch (e) {
      setReplanErr((e as Error).message.slice(0, 300));
    }
  };
  return (
    <div className="w-page">
      <PageHeader
        kicker="Proof · 09"
        title="Rewards"
        stamps={
          <FeatureStatus ids={['hoodlock-read', 'hoodlock-actions', 'weekly-rewards', 'omega-token']} what={economicsState().rewards ? { Live: 'HoodLock locks and weekly rewards' } : { Live: 'HoodLock locks', 'Launching soon': 'weekly rewards', 'Coming soon': '$OMEGA' }} />
        }
        lede={<span className="w-lede-1">{OMEGA_TOKEN_TEXT.earn} Paid every week.</span>}
      />
      <div className="w-split w-split--wide">
        <Section n="01" title="Your HoodLock locks">
          {!v.account ? (
            <ConnectWalletPrompt />
          ) : (
            <QueryView q={q} label="HoodLock locks" rows={4}>
              {(d) => (
                <div className="w-stack">
                  {d.active.length + d.withdrawn.length === 0 ? (
                    <EmptyState title="No locks yet" body="This address hasn’t locked anything on HoodLock." />
                  ) : (
                    <div className="w-table-wrap">
                      <table className="w-table">
                        <thead>
                          <tr>
                            <th>Lock</th>
                            <th>Token</th>
                            <th className="num">Amount</th>
                            <th>Unlocks</th>
                            <th>State</th>
                            <th>Earns rewards?</th>
                            <th>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {[...d.active, ...d.withdrawn].map((l) => (
                            <tr key={l.id.toString()}>
                              <td className="data">
                                <a className="om-link" href={`https://hoodlock.tech/proof/lock/${l.id.toString()}`} target="_blank" rel="noopener noreferrer" title="Open the proof of this lock on HoodLock" data-testid="lock-proof-link">
                                  #{l.id.toString()}
                                </a>
                              </td>
                              <td title={l.token}>
                                <TokenChip asset={{ chainId: CHAIN, address: l.token, symbol: l.symbol }} size={22} {...(l.tokenVerified ? { trusted: true } : {})} />
                              </td>
                              <td className="num">{l.decimals !== null ? formatUnits(l.amount, l.decimals) : `${l.amount} base units`}</td>
                              <td className="data">{fmtDate(Number(l.unlockTime) * 1000)}</td>
                              <td>{l.withdrawn ? 'Withdrawn' : l.unlocked ? 'Unlocked, not withdrawn' : 'Locked'}</td>
                              <td>
                                No{omegaToken(4663) ? <span className="w-fresh">, {l.eligibilityReason}</span> : null}
                              </td>
                              <td>
                                <LockActions lock={l} onPlan={(p) => (setActive(p), setReplanErr(null))} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {pendingHl.map((j) => (
                    <Note key={j.job.id} k={j.job.state === 'submitted' ? 'Sent' : 'Waiting to confirm'}>
                      {j.meta.summary ?? j.meta.title} · {j.job.state}. {j.job.state === 'submitted' ? 'The list updates once the network accepts it.' : 'Accepted by the network, waiting to confirm.'}
                    </Note>
                  ))}
                  {d.staleIds.length ? <Note k="Transferred">{d.staleIds.length} lock(s) now belong to someone else, so they are hidden.</Note> : null}
                </div>
              )}
            </QueryView>
          )}
        </Section>
        <Section n="02" title="Lock tokens on HoodLock">
          <LockForm />
        </Section>
      </div>
      {active ? (
        <Section n="03" title="Check and approve" aside={<span className="om-micro">{active.plan.steps.length} step{active.plan.steps.length > 1 ? 's' : ''}</span>} id="hoodlock-review">
          <HoodLockReview key={active.jobIds.join(',')} active={active} onClose={() => setActive(null)} onReplan={() => void replan()} />
          {replanErr ? <Note k="Please check again" tone="warn">{replanErr}</Note> : null}
        </Section>
      ) : null}
      {economicsState().rewards && v.account ? <ClaimSection account={v.account} env={v.env} /> : null}
    </div>
  );
}

/** Weekly rewards ready to claim (shown once weekly rewards are Live). Each claim is checked on chain first. */
function ClaimSection({ account, env }: { account: `0x${string}`; env: ReturnType<typeof useView>['env'] }) {
  const q = useQuery<ClaimableReward[]>(`rewards:claims:${CHAIN}:${account}`, async () => {
    const rc = readClient(CHAIN);
    return { data: await readClaimable(rc, apiClient(), account, CHAIN), source: rc.provider };
  }, { timeoutMs: 60_000, maxAgeMs: 60_000 });
  const [open, setOpen] = useState<{ c: ClaimableReward; jobId: string; tx: BuiltTx; material: Material } | null>(null);
  const start = async (c: ClaimableReward) => {
    const call = claimCall(c, account);
    const tx: BuiltTx = { chainId: CHAIN, to: call.to, data: call.data, value: 0n };
    const material = txMaterial(account, tx, { recipient: call.to });
    const block = await readClient(CHAIN).client.getBlockNumber();
    const job = openReview(jobs(), { kind: 'transfer', material, meta: { title: `Claim week ${c.epoch} rewards`, route: '/rewards', summary: `claim(${c.epoch}, ${c.asset}, ${c.amount})`, environment: env }, simulatedAtBlock: block });
    setOpen({ c, jobId: job.job.id, tx, material });
  };
  const sym = (a: string) => (a.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ? 'ETH' : (TOKENS_4663.find((t) => t.address === a.toLowerCase())?.symbol ?? a));
  const dec = (a: string) => (a.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ? 18 : (TOKENS_4663.find((t) => t.address === a.toLowerCase())?.decimals ?? 18));
  return (
    <Section n="04" title="Claim weekly rewards" id="reward-claims">
      <QueryView q={q} label="weekly rewards" rows={2}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState title="Nothing to claim" body="Rewards appear here after each week's results are published and their 2-day check period ends." />
          ) : (
            <ul className="w-stack">
              {rows.map((c) => (
                <li key={`${c.epoch}:${c.asset}`} className="w-row">
                  <span className="data">Week {c.epoch}</span>
                  <span className="num">{formatUnits(c.amount, dec(c.asset))} {sym(c.asset)}</span>
                  <Button size="sm" onClick={() => void start(c)} disabled={!!open}>
                    Claim
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </QueryView>
      {open ? (
        <TxFlow
          key={open.jobId}
          jobId={open.jobId}
          kind="hoodlock"
          tx={open.tx}
          material={open.material}
          action={`Claim week ${open.c.epoch} rewards`}
          values={{
            origin: 'Omega web (this page)',
            account,
            chain: `Robinhood Chain ${CHAIN}`,
            recipient: `Reward distributor ${open.c.distributor}`,
            amount: '0',
            balanceChange: [{ label: 'You receive', value: `${formatUnits(open.c.amount, dec(open.c.asset))} ${sym(open.c.asset)}` }],
            permissions: [],
            feeProvider: 'Not applicable',
            feeNetwork: 'Network gas',
            feeOmega: '0',
            slippage: 'Not applicable',
            minReceived: 'Not applicable',
            expiresAt: Date.now() + 10 * 60_000,
          }}
          onClose={() => setOpen(null)}
          onRejected={() => setOpen(null)}
          onSubmitted={() => (setOpen(null), q.refetch())}
        >
          <Note k="What this does">Calls claim on the reward distributor with your published Merkle proof. The contract pays this address only, once per week and asset.</Note>
        </TxFlow>
      ) : null}
    </Section>
  );
}
