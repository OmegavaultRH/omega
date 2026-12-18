import { Button } from '@omega/design';
import { useState } from 'react';

type D = { id: string; time: string; amount: string };
const ROUNDS: { title: string; deposits: D[]; withdrawal: { time: string; amount: string }; truth: string; lesson: (right: boolean) => string }[] = [
  {
    title: 'Round 1 · varied amounts, short wait',
    deposits: [
      { id: 'D1', time: 'Mon 09:02', amount: '100.00' }, { id: 'D2', time: 'Mon 09:40', amount: '250.00' }, { id: 'D3', time: 'Mon 10:15', amount: '137.42' },
      { id: 'D4', time: 'Mon 10:31', amount: '500.00' }, { id: 'D5', time: 'Mon 11:02', amount: '100.00' }, { id: 'D6', time: 'Mon 11:20', amount: '1,000.00' },
    ],
    withdrawal: { time: 'Mon 11:45', amount: '137.42' }, truth: 'D3',
    lesson: (r) => (r ? 'Right, and anyone could do it. A unique amount links a withdrawal to its deposit without breaking any cryptography.' : 'It was D3: the only deposit with that exact amount. Anyone reading the ledger can match it.'),
  },
  {
    title: 'Round 2 · same amounts, days apart',
    deposits: [
      { id: 'D1', time: 'Mon 09:02', amount: '100.00' }, { id: 'D2', time: 'Mon 14:40', amount: '100.00' }, { id: 'D3', time: 'Tue 08:15', amount: '100.00' },
      { id: 'D4', time: 'Tue 19:31', amount: '100.00' }, { id: 'D5', time: 'Wed 11:02', amount: '100.00' }, { id: 'D6', time: 'Wed 16:20', amount: '100.00' },
    ],
    withdrawal: { time: 'Sat 10:05', amount: '100.00' }, truth: 'D4',
    lesson: () => 'The simulation knows it was D4. The ledger does not say: any of the six fits. With six deposits a guess is right one time in six. A larger pool means a weaker guess.',
  },
];

/** E5: synthetic data comparison as a matching game. */
export function CompareExhibit({ onFinish }: { onFinish: () => void }) {
  const [round, setRound] = useState(0);
  const [pick, setPick] = useState<string | null>(null);
  const R = ROUNDS[round]!;
  const choose = (id: string) => { if (pick) return; setPick(id); if (round === ROUNDS.length - 1) onFinish(); };
  return (
    <div className="ex-compare">
      <p className="micro">{R.title} · synthetic ledger</p>
      <p className="ex-q">Withdrawal of <b className="num">{R.withdrawal.amount}</b> USDG on {R.withdrawal.time}. Which deposit paid for it?</p>
      <div className="cmp-grid" role="group" aria-label="Deposits">
        {R.deposits.map((d) => {
          const state = !pick ? '' : `${d.id === R.truth ? 'is-truth' : ''} ${d.id === pick ? 'is-pick' : ''}`;
          return (
            <button key={d.id} type="button" className={`cmp-cell ${state}`} onClick={() => choose(d.id)} aria-pressed={pick === d.id} disabled={!!pick && pick !== d.id}>
              <span className="micro">{d.id}</span><span className="data">{d.time}</span><span className="data num cmp-amt">{d.amount}</span>
            </button>
          );
        })}
      </div>
      {pick && (
        <div className="cmp-result" role="status">
          <p>{R.lesson(pick === R.truth)}</p>
          {round < ROUNDS.length - 1
            ? <Button variant="ink" arrow onClick={() => { setRound(round + 1); setPick(null); }}>Next round</Button>
            : <button type="button" className="chip" onClick={() => { setRound(0); setPick(null); }}>Play again</button>}
        </div>
      )}
    </div>
  );
}
