import { Chapter } from '../components/Chapter.tsx';
import { Link } from '../lib/router.tsx';
import { LAB_EXHIBITS } from '../content/lab.ts';
import { economicsState, omegaLaunchText } from '../lib/domain.ts';

/** Nº 004: the doorway to the Lab. */
export function LabDoor() {
  return (
    <Chapter id="lab-door" no="003" kicker="Privacy Lab" aside="Simulation · no wallet · no network"
      title={<>Try privacy<br />before you trust it.</>}
      lede={<p>Screen an approval, shield a transfer, recover a vault, try to trace a payment. No wallet, no money. Five exhibits, each isolated and labelled as a simulation.</p>}>
      <div className="page labdoor">
        <div className="labdoor-plan" aria-hidden="true">
          <div className="ld-courtyard"><span className="micro">Courtyard · public</span>{Array.from({ length: 18 }, (_, i) => <i key={i} />)}</div>
          <div className="ld-walls"><span className="micro">Walls · shielded</span>{Array.from({ length: 12 }, (_, i) => <i key={i} />)}</div>
          <div className="ld-door" />
        </div>
        <div>
          <ol className="labdoor-list">
            {LAB_EXHIBITS.map((e) => (
              <li key={e.id}><Link to={`/lab#${e.id}`}><span className="micro">{e.no}</span><span className="title">{e.name}</span><span className="muted">{e.line}</span></Link></li>
            ))}
          </ol>
          <Link className="om-btn om-btn--ink" to="/lab">Enter the Lab <span className="om-btn__arrow" aria-hidden="true">→</span></Link>
        </div>
      </div>
    </Chapter>
  );
}

/** Nº 006: the Proof Machine, shown honestly empty. The full machine (with the API) is on /proof. */
export function ProofDoor() {
  return (
    <Chapter id="proof-door" no="005" kicker="Proof Machine" aside="40 · 50 · 10"
      title="Revenue Split."
      lede={<p>Lock $OMEGA, earn half of Omega’s product fees. Every fee Omega’s products take is split by contract: 50 % goes to the people who lock $OMEGA on HoodLock, paid out every week once rewards start. 40 % buys and burns $LOCK. 10 % goes to the team. {economicsState().split ? 'Fees are charged, collected and split by contract on chain; weekly payouts start once rewards start. Every payout will be checkable on-chain.' : 'Fees are charged and collected now; splitting starts when the $LOCK buyback is connected, and nothing has been paid out yet. Every payout will be checkable on-chain.'}</p>}>
      <div className="page proofdoor">
        <div className="empty-press" role="img" aria-label="An empty press: three dotted beds labelled 40, 50 and 10 percent, with no printed cells.">
          {[['40', 'HoodLock · buy and burn $LOCK'], ['50', 'People who lock $OMEGA · paid weekly'], ['10', 'Team and operations']].map(([n, l]) => (
            <div key={n} className="ep-bed"><span className="display ep-n">{n}<small>%</small></span><span className="ep-cells">{Array.from({ length: Number(n) / 2 }, (_, i) => <i key={i} />)}</span><span className="micro">{l}</span></div>
          ))}
        </div>
        <div className="proofdoor-side">
          <p>{economicsState().split ? 'Omega product fees are charged, collected and split 40/50/10 by contract on chain, and the $LOCK buyback and burn is live. Every settlement, purchase and burn prints on the Proof Machine.' : 'Why empty: Omega product fees are charged and collected on chain, but the 40/50/10 split and the $LOCK buyback start when the buyback is connected (Launching soon).'} {omegaLaunchText('$OMEGA has not launched yet (it launches on Pons).')}</p>
          <Link className="om-btn om-btn--ink" to="/proof">Open the Proof Machine <span className="om-btn__arrow" aria-hidden="true">→</span></Link>
          <Link className="om-btn om-btn--outline" to="/token">About $OMEGA <span className="om-btn__arrow" aria-hidden="true">→</span></Link>
        </div>
      </div>
    </Chapter>
  );
}
