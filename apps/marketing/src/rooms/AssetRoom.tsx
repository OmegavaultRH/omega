import { useEffect, useRef, useState } from 'react';
import { Lattice, ProofTape, Stamp, type TapeEvent, Button } from '@omega/design';
import { useMotion } from '../lib/motion.tsx';

/** Robinhood Chain finality model (docs/chain-support-matrix.md). Times are illustrative and compressed in the demo. */
const STAGES = [
  { k: 'signed', label: 'Signed by your device', t: '0 s' },
  { k: 'submitted', label: 'Submitted to the sequencer', t: '< 1 s' },
  { k: 'included', label: 'Soft-confirmed in an L2 block', t: '< 1 s' },
  { k: 'posted', label: 'Batch posted to Ethereum', t: 'minutes' },
  { k: 'final', label: 'Ethereum finality', t: '~13 min after posting' },
] as const;

const U = 10n ** 6n; // USDG has 6 decimals

/** Room 02: a protected asset. Hatched while in transit; inked only at finality. Simulation. */
export function AssetRoom() {
  const { motion } = useMotion();
  const [stage, setStage] = useState(-1);
  const [auto, setAuto] = useState(false);
  const timer = useRef<number>(0);
  const final = stage === STAGES.length - 1;
  useEffect(() => {
    if (!auto) return;
    if (final) { setAuto(false); return; }
    timer.current = window.setTimeout(() => setStage((s) => s + 1), motion ? 900 : 0);
    return () => clearTimeout(timer.current);
  }, [auto, stage, final, motion]);

  const wallet = stage < 0 ? 400n * U : 300n * U;
  const transit = stage >= 0 ? 100n * U : 0n;
  const events: TapeEvent[] = STAGES.slice(0, stage + 1).map((s, i) => ({
    id: s.k, time: s.t, label: s.label, stage: i === STAGES.length - 1 ? 'final' : 'pending',
  }));

  return (
    <div className="room-grid">
      <div className="asset-beds">
        <Lattice title="Ordinary wallet" symbol="USDG" decimals={6} unitRaw={10n * U} columns={10} cell={18}
          segments={[{ id: 'w', amountRaw: wallet, style: 'outline', label: 'Wallet balance' }]} demo />
        <div className={`asset-arrow ${stage >= 0 && !final ? 'is-moving' : ''}`} aria-hidden="true"><span /></div>
        <Lattice title="Vault · walled" symbol="USDG" decimals={6} unitRaw={10n * U} columns={10} cell={18}
          segments={[
            { id: 'v', amountRaw: 200n * U, style: 'ink', label: 'Vault balance, final' },
            { id: 't', amountRaw: transit, style: final ? 'ink' : 'hatch', label: final ? 'Deposit, final' : 'Deposit, in transit, not final' },
          ]} demo className="bed-walled" />
        <p className="asset-sum data">
          Vault counts <b>{final ? '300.000000' : '200.000000'} USDG</b>{transit > 0n && !final ? ' · 100.000000 USDG in transit is not counted until final' : ''}
        </p>
      </div>
      <div className="room-side">
        <p className="room-q">When is a deposit real?</p>
        <ol className="stages">
          {STAGES.map((s, i) => (
            <li key={s.k} className={i < stage ? 'is-done' : i === stage ? 'is-now' : ''} aria-current={i === stage ? 'step' : undefined}>
              <i aria-hidden="true" /><span>{s.label}</span><span className="micro muted">{s.t}</span>
            </li>
          ))}
        </ol>
        <div className="room-actions">
          <Button variant="ink" arrow onClick={() => setStage((s) => Math.min(STAGES.length - 1, s + 1))} disabled={final}>
            {stage < 0 ? 'Deposit 100 USDG' : 'Next stage'}
          </Button>
          <Button variant="outline" onClick={() => { if (final) setStage(-1); setAuto(true); }} disabled={auto}>Play, time compressed</Button>
          <button type="button" className="chip" onClick={() => { setAuto(false); setStage(-1); }}>Reset</button>
        </div>
        <div aria-live="polite">{final ? <Stamp kind="final" detail="simulated" /> : stage >= 0 ? <Stamp kind="pending" detail="not final" /> : <Stamp kind="demo" />}</div>
        <ProofTape title="Deposit" meta="Simulation · times illustrative" events={events} emptyText="No deposit yet." printNewest={motion} />
      </div>
    </div>
  );
}
