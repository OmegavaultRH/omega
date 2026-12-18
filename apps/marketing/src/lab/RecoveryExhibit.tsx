import { useState } from 'react';
import { ProofTape, Stamp, type TapeEvent, Button } from '@omega/design';

type Scenario = null | 'lost' | 'stolen';
const DELAY = 7; // days, illustrative (the vault allows 2–90 days)

/** E4: timelocked recovery. Lost every device → recover after the delay. Kit stolen → cancel from a device you still hold. */
export function RecoveryExhibit({ onFinish }: { onFinish: () => void }) {
  const [sc, setSc] = useState<Scenario>(null);
  const [day, setDay] = useState(-1); // -1 not started
  const [cancelled, setCancelled] = useState(false);
  const [tape, setTape] = useState<TapeEvent[]>([]);
  const print = (label: string, stage: TapeEvent['stage'], t?: string) => setTape((x) => [...x, { id: String(x.length), time: t ?? (day < 0 ? 'day 0' : `day ${day}`), label, stage }]);
  const start = (s: Scenario) => { setSc(s); setDay(-1); setCancelled(false); setTape([]); };
  const begin = () => { setDay(0); print(sc === 'lost' ? 'You start recovery with your kit on a new device.' : 'Someone with your stolen kit starts recovery.', 'pending', 'day 0'); };
  const advance = () => {
    const d = Math.min(DELAY, day + 1); setDay(d);
    if (d === DELAY && !cancelled) {
      print(sc === 'lost' ? 'Delay over. New device enrolled, old devices revoked.' : 'Delay over. The attacker’s device is enrolled.', sc === 'lost' ? 'final' : 'finding', `day ${d}`);
      onFinish();
    }
  };
  const cancel = () => { setCancelled(true); print('Your phone signs CANCEL_RECOVERY. The request is void; rotate the recovery key next.', 'final'); onFinish(); };
  const devices = sc === 'lost' ? [['Phone', 'lost'], ['Laptop', 'lost']] : [['Phone', 'active · in your hand'], ['Laptop', 'active']];

  return (
    <div className="ex-recovery">
      <div className="x-steps" role="radiogroup" aria-label="Scenario">
        <button type="button" className="chip" role="radio" aria-checked={sc === 'lost'} onClick={() => start('lost')}>I lost every device</button>
        <button type="button" className="chip" role="radio" aria-checked={sc === 'stolen'} onClick={() => start('stolen')}>My recovery kit was stolen</button>
      </div>
      {sc === null ? <p className="muted">Pick a scenario. The vault has two enrolled devices and one recovery kit kept offline.</p> : (
        <>
          <div className="rc-grid">
            <dl className="rows">
              {devices.map(([d, s]) => <div key={d}><dt>{d}</dt><dd>{s}</dd></div>)}
              <div><dt>recovery kit</dt><dd>{sc === 'lost' ? 'with you, offline' : 'stolen'}</dd></div>
              <div><dt>delay</dt><dd>{DELAY} days (illustrative; 2–90 allowed)</dd></div>
            </dl>
            <div className="rc-days" role="img" aria-label={day < 0 ? 'Recovery not started' : `Day ${day} of ${DELAY}${cancelled ? ', cancelled' : ''}`}>
              {Array.from({ length: DELAY }, (_, i) => <i key={i} className={cancelled ? 'is-void' : day >= DELAY ? 'is-ink' : i < day ? 'is-hatch' : ''} />)}
              <span className="micro">{day < 0 ? 'Not started' : cancelled ? 'Cancelled' : day >= DELAY ? 'Delay over' : `Day ${day} of ${DELAY}`}</span>
            </div>
          </div>
          <div className="room-actions">
            {day < 0 && <Button variant="ink" onClick={begin}>{sc === 'lost' ? 'Start recovery with the kit' : 'The attacker starts recovery'}</Button>}
            {day >= 0 && day < DELAY && !cancelled && <Button variant="outline" onClick={advance}>Wait one day</Button>}
            {sc === 'stolen' && day >= 0 && day < DELAY && !cancelled && <Button variant="ink" onClick={cancel}>Cancel from your phone</Button>}
            {(cancelled || day >= DELAY) && <Stamp kind="final" detail="simulated" />}
          </div>
          {sc === 'lost' && day >= 0 && <p className="room-fine muted">Nobody can cancel: no enrolled device is left. That is the case the delay is for.</p>}
          <ProofTape title="Vault log" meta="Simulation" events={tape} emptyText="Nothing yet." />
        </>
      )}
    </div>
  );
}
