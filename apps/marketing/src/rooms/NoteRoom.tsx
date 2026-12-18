import { useMemo, useState } from 'react';
import { ProofTape, type TapeEvent, Button } from '@omega/design';
import { keccakText, short } from '../lib/hash.ts';

/**
 * Room 03: note ownership. commitment = H(value, label, H(nullifier, secret)); spending publishes H(nullifier).
 * Real hashing (keccak256 as a stand-in for Poseidon), made-up inputs. Simulation.
 */
const LEAVES = 11;

export function NoteRoom() {
  const [phase, setPhase] = useState<'note' | 'sealed' | 'spent'>('note');
  const [tape, setTape] = useState<TapeEvent[]>([]);
  const [seed, setSeed] = useState(1);
  const note = useMemo(() => {
    const nullifier = keccakText('nullifier:' + seed).slice(0, 26);
    const secret = keccakText('secret:' + seed).slice(0, 26);
    const pre = keccakText(nullifier + secret);
    const commitment = keccakText('1250000000|label-7|' + pre);
    const nullifierHash = keccakText(nullifier);
    return { nullifier, secret, commitment, nullifierHash };
  }, [seed]);
  const print = (label: string, stage: TapeEvent['stage']) => setTape((t) => [...t, { id: String(t.length), time: `#${t.length + 1}`, label, stage }].slice(-4));

  const seal = () => { setPhase('sealed'); print(`Deposit publishes commitment ${short(note.commitment)}. Not who can spend it.`, 'final'); };
  const spend = () => {
    if (phase === 'spent') return print(`Rejected: nullifier hash ${short(note.nullifierHash)} is already on the spent list.`, 'finding');
    setPhase('spent'); print(`Withdrawal publishes nullifier hash ${short(note.nullifierHash)} and a proof. Which leaf it spends is not stated.`, 'final');
  };
  const reset = () => { setPhase('note'); setTape([]); setSeed((s) => s + 1); };
  const mineIdx = 7;

  return (
    <div className="room-grid">
      <div className="notes">
        <div className={`note-card ${phase !== 'note' ? 'is-sealed' : ''}`}>
          <p className="micro">Your note · on your device</p>
          <dl className="rows">
            <div><dt>value</dt><dd>1,250.000000 USDG</dd></div>
            <div><dt>nullifier</dt><dd className="secret">{note.nullifier}…</dd></div>
            <div><dt>secret</dt><dd className="secret">{note.secret}…</dd></div>
          </dl>
          <p className="note-eq data">commitment = H(value, label, H(nullifier, secret))<br />nullifier hash = H(nullifier)</p>
        </div>
        <div className="tree" aria-label={`Pool tree: ${LEAVES + (phase !== 'note' ? 1 : 0)} commitments`}>
          <p className="micro">Pool · public commitments</p>
          <div className="leaves">
            {Array.from({ length: LEAVES + 1 }, (_, i) => {
              const mine = i === mineIdx;
              if (mine && phase === 'note') return <span key={i} className="leaf leaf-empty" title="empty" />;
              return <span key={i} className={`leaf ${mine ? 'leaf-mine' : ''}`} title={mine ? note.commitment : 'someone else’s commitment'}>{mine ? '' : ''}</span>;
            })}
          </div>
          <p className="data muted">{phase === 'note' ? 'Your commitment is not in the pool yet.' : <>Leaf {mineIdx}: {short(note.commitment, 10, 6)}. It looks like every other leaf.</>}</p>
        </div>
        <div className="spent" aria-label="Spent list">
          <p className="micro">Spent list · public nullifier hashes</p>
          <ul>
            <li className="data muted">0x41c0…9e1d</li><li className="data muted">0x07aa…13f0</li>
            {phase === 'spent' && <li className="data is-new">{short(note.nullifierHash, 10, 6)}</li>}
          </ul>
        </div>
      </div>
      <div className="room-side">
        <p className="room-q">How do you own a note without saying it is yours?</p>
        <ol className="explain">
          <li><b>Seal.</b> The pool stores only a commitment. It hides the value’s owner behind your secret.</li>
          <li><b>Spend.</b> A zero-knowledge proof shows you know the secret of some leaf, without saying which.</li>
          <li><b>Never twice.</b> The nullifier hash is published. The same note cannot be spent again, and the hash does not point at the leaf.</li>
        </ol>
        <div className="room-actions">
          <Button variant="ink" onClick={seal} disabled={phase !== 'note'}>Seal into pool</Button>
          <Button variant="outline" onClick={spend} disabled={phase === 'note'}>{phase === 'spent' ? 'Try to spend again' : 'Spend note'}</Button>
          <button type="button" className="chip" onClick={reset}>New note</button>
        </div>
        <ProofTape title="Pool log" meta="Simulation · keccak stands in for Poseidon" events={tape} emptyText="Nothing published." />
      </div>
    </div>
  );
}
