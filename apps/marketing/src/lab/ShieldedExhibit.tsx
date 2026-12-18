import { useState } from 'react';
import { Stamp, Button } from '@omega/design';

type Row = { who: string; what: string; amount: string; mine?: boolean };
const OTHERS: Row[] = [
  { who: '0xd0d0…0001', what: 'deposit', amount: '100.00' },
  { who: '0xd0d0…0002', what: 'deposit', amount: '100.00' },
  { who: '0xd0d0…0003', what: 'deposit', amount: '250.00' },
  { who: '0xd0d0…0004', what: 'deposit', amount: '100.00' },
];

/** E3: deposit from A, let others deposit, withdraw to B through a relayer. The ledger and the device side by side. */
export function ShieldedExhibit({ onFinish }: { onFinish: () => void }) {
  const [unique, setUnique] = useState(false);
  const [step, setStep] = useState(0); // 0 start · 1 deposited · 2..5 others · 6 withdrawn
  const amount = unique ? '137.42' : '100.00';
  const others = Math.max(0, Math.min(OTHERS.length, step - 1));
  const ledger: Row[] = [];
  if (step >= 1) ledger.push({ who: '0xa11ce…a11ce (you)', what: 'deposit', amount, mine: true });
  ledger.push(...OTHERS.slice(0, others));
  if (step >= 6) ledger.push({ who: 'relayer → 0xb0b…0b0b', what: 'withdraw', amount });
  const next = () => { const n = step === 0 ? 1 : step < 5 ? step + 1 : 6; setStep(n); if (n === 6) onFinish(); };
  const label = step === 0 ? `Deposit ${amount} USDG` : step < 5 ? 'Let time pass (another deposit)' : step === 5 ? 'Withdraw to B via a relayer' : '';
  const sameAmount = OTHERS.slice(0, others).filter((r) => r.amount === amount).length + (step >= 1 ? 1 : 0);

  return (
    <div className="ex-shielded">
      <div className="x-steps" role="radiogroup" aria-label="Amount">
        <button type="button" className="chip" role="radio" aria-checked={!unique} disabled={step > 0} onClick={() => setUnique(false)}>Common amount · 100.00</button>
        <button type="button" className="chip" role="radio" aria-checked={unique} disabled={step > 0} onClick={() => setUnique(true)}>Unique amount · 137.42</button>
      </div>
      <div className="sh-panes">
        <section className="sh-pane sh-public" aria-label="Public ledger">
          <p className="micro">Public ledger · pool contract · demo addresses</p>
          <ol className="sh-ledger">
            {ledger.length === 0 && <li className="muted">Nothing yet.</li>}
            {ledger.map((r, i) => (
              <li key={i} className={r.what === 'withdraw' ? 'is-w' : ''}>
                <span className="data">{r.who}</span><span className="micro">{r.what}</span><span className="data num">{r.amount}</span>
              </li>
            ))}
          </ol>
          {step >= 6 && <p className="sh-verdict">No line joins you to B on chain. But {sameAmount === 1 ? <b>only one deposit has the same amount: yours.</b> : <b>{sameAmount} deposits share this amount.</b>}</p>}
        </section>
        <section className="sh-pane sh-device" aria-label="Your device">
          <p className="micro">Your device · never published</p>
          {step === 0 ? <p className="muted">No note.</p> : (
            <dl className="rows">
              <div><dt>note</dt><dd>{amount} USDG</dd></div>
              <div><dt>secret</dt><dd>•••• stored on this device</dd></div>
              <div><dt>status</dt><dd>{step >= 6 ? 'spent · nullifier hash published' : 'unspent'}</dd></div>
              <div><dt>others in pool</dt><dd>{others} deposits after yours</dd></div>
            </dl>
          )}
        </section>
      </div>
      <div className="room-actions">
        {step < 6 ? <Button variant="ink" arrow onClick={next}>{label}</Button>
          : <><Stamp kind="final" detail="simulated" /><button type="button" className="chip" onClick={() => setStep(0)}>Run again</button></>}
      </div>
      <p className="room-fine muted">Simulation of the Privacy Pools design: deposits and withdrawals are public; the pool hides the link only. This design has no transfers inside the pool.</p>
    </div>
  );
}
