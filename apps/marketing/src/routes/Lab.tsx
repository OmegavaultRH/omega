
import { MissionList } from '@omega/design';
import { LAB_EXHIBITS, type ExhibitId } from '../content/lab.ts';
import { Exhibit } from '../lab/Exhibit.tsx';
import { useLabProgress } from '../lab/progress.ts';
import { DepositExhibit } from '../lab/DepositExhibit.tsx';
import { ApprovalExhibit } from '../lab/ApprovalExhibit.tsx';
import { ShieldedExhibit } from '../lab/ShieldedExhibit.tsx';
import { RecoveryExhibit } from '../lab/RecoveryExhibit.tsx';
import { CompareExhibit } from '../lab/CompareExhibit.tsx';
import { useScrollToHash } from '../lib/useHash.ts';

const LEARN: Record<ExhibitId, { what: string; learn: string }> = {
  deposit: { what: 'The real Omega Core component with demo balances. Review, authorize (simulated) and follow the deposit to finality.', learn: 'Why a pending amount is hatched and never counted until final.' },
  approval: { what: 'A made-up site asks for an unlimited token approval. The review and the finding are the real components.', learn: 'What “unlimited” allows, and how an exact amount changes it.' },
  shielded: { what: 'A deposit into a privacy pool from your address, others joining, then a withdrawal to someone else.', learn: 'What the pool hides (the link) and what it does not (amounts, times, addresses).' },
  recovery: { what: 'A vault with two devices and an offline recovery kit, under a recovery delay.', learn: 'Why recovery waits, and how a device you still hold stops a stolen kit.' },
  compare: { what: 'Two synthetic ledgers. Match a withdrawal to its deposit.', learn: 'How amount and timing leak links that cryptography cannot hide.' },
};

export default function Lab() {
  const { done, finish, reset } = useLabProgress();
  useScrollToHash();
  const C = { deposit: DepositExhibit, approval: ApprovalExhibit, shielded: ShieldedExhibit, recovery: RecoveryExhibit, compare: CompareExhibit } as const;
  return (
    <div className="lab">
      <header className="lab-head page page-top">
        <div className="kicker"><span className="micro">Nº 004 · Privacy Lab</span><span className="micro muted">Simulation · no wallet · no signing · no network</span></div>
        <h1 className="display lab-title">Privacy Lab</h1>
        <div className="lab-intro">
          <p className="lede">See the advantage before you trust it. Five exhibits you can play without a wallet or money: screen an approval, shield a transfer, recover a vault, try to trace a payment. Each one is a simulation, isolated from everything live: nothing is signed and nothing leaves this page.</p>
          <div className="lab-progress">
            <MissionList headingLevel={2} title="Your visit" caveat="Exhibits you finished, stored only in this browser. Not a score."
              items={LAB_EXHIBITS.map((e) => ({ id: e.id, label: `${e.no} ${e.name}`, done: done.includes(e.id), verification: 'local' as const, onOpen: () => document.getElementById(e.id)?.scrollIntoView({ block: 'start' }) }))} />
            {done.length > 0 && <button type="button" className="chip" onClick={reset}>Forget progress</button>}
          </div>
        </div>
      </header>
      <div className="page lab-floor">
        {LAB_EXHIBITS.map((e) => {
          const X = C[e.id];
          return (
            <Exhibit key={e.id} id={e.id} no={e.no} name={e.name} what={LEARN[e.id].what} learn={LEARN[e.id].learn} finished={done.includes(e.id)}>
              <X onFinish={() => finish(e.id)} />
            </Exhibit>
          );
        })}
      </div>
    </div>
  );
}
