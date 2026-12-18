import { useEffect, useMemo, useState } from 'react';
import { OmegaCore, Receipt, Stamp, TxReview, type PendingOp, Button } from '@omega/design';
import { useMotion } from '../lib/motion.tsx';

const ETH = 10n ** 18n;
const DEST = [
  { id: 'protect', label: 'Protect' }, { id: 'privacy', label: 'Privacy' }, { id: 'activity', label: 'Activity' },
  { id: 'security', label: 'Security' }, { id: 'proof', label: 'Proof' },
];
const STAGES = ['submitted', 'included', 'confirming'] as const;
const AMOUNTS = [{ raw: ETH / 4n, t: '0.2500' }, { raw: ETH / 2n, t: '0.5000' }];

/** E1: a guided mock deposit using the real Omega Core component with demo balances. */
export function DepositExhibit({ onFinish }: { onFinish: () => void }) {
  const { motion } = useMotion();
  const [amt, setAmt] = useState(1);
  const [expires] = useState(() => Date.now() + 15 * 60_000);
  const [step, setStep] = useState<'choose' | 'review' | 'pending' | 'final'>('choose');
  const [stage, setStage] = useState(0);
  const a = AMOUNTS[amt]!;
  const base = { vault: 2n * ETH, wallet: 1n * ETH };
  useEffect(() => {
    if (step !== 'pending') return;
    const t = setTimeout(() => {
      if (stage < STAGES.length - 1) setStage(stage + 1);
      else { setStep('final'); onFinish(); }
    }, motion ? 1300 : 600);
    return () => clearTimeout(t);
  }, [step, stage, motion, onFinish]);
  const pending: PendingOp[] = useMemo(() => (step === 'pending' ? [{ id: 'd1', kind: 'deposit', amountRaw: a.raw, stage: STAGES[stage]! }] : []), [step, stage, a.raw]);
  const vault = step === 'final' ? base.vault + a.raw : base.vault;
  const wallet = step === 'choose' || step === 'review' ? base.wallet : base.wallet - a.raw;
  const state = step === 'pending' ? 'pending' : step === 'final' ? 'final' : 'demo';

  return (
    <div className="ex-deposit">
      <div className="ex-core">
        <OmegaCore state={state} vaultName="Demo vault Ω-01"
          vaultBalance={{ raw: vault, decimals: 18, symbol: 'ETH' }} walletBalance={{ raw: wallet, decimals: 18, symbol: 'ETH' }}
          pending={pending} findings={[]} destinations={DEST} finalBlock={step === 'final' ? 1284331n : undefined}
          pulseKey={step === 'final' ? 'final' : undefined} pulseMessage="Deposit final (simulated)." compact />
      </div>
      <div className="ex-flow">
        {step === 'choose' && (
          <div className="ex-step">
            <p className="ex-q">How much should move into the vault?</p>
            <div className="x-steps" role="radiogroup" aria-label="Amount">
              {AMOUNTS.map((x, i) => <button key={x.t} type="button" className="chip" role="radio" aria-checked={amt === i} onClick={() => setAmt(i)}>{x.t} ETH</button>)}
            </div>
            <p className="muted">Demo wallet holds 1.0000 ETH. The vault already holds 2.0000 ETH. Both are made up.</p>
            <Button variant="ink" arrow onClick={() => setStep('review')}>Review deposit</Button>
          </div>
        )}
        {step === 'review' && (
          <TxReview demo action={`Protect ${a.t} ETH`}
            origin="Privacy Lab · simulation" account="Demo wallet 0xa11ce…a11ce (demo address)" chain="Simulation · no network" recipient="Demo vault Ω-01"
            amount={`${a.t} ETH`} balanceChange={[{ label: 'Wallet', value: `−${a.t} ETH` }, { label: 'Vault', value: `+${a.t} ETH after finality` }]}
            permissions={[]} feeProvider="Not applicable" feeNetwork="None (simulation)" feeOmega="None. Vault deposits are free" slippage="Not applicable" minReceived="Not applicable"
            signingMethod="Simulated wallet signature. Nothing is signed" expiresAt={expires}
            onReject={() => setStep('choose')} onAuthorize={() => { setStage(0); setStep('pending'); }} />
        )}
        {(step === 'pending' || step === 'final') && (
          <Receipt title="Deposit" pending={step === 'pending'} stamp={step === 'final' ? <Stamp kind="final" detail="simulated" /> : <Stamp kind="pending" detail={STAGES[stage]} />}>
            <dl className="rows">
              <div><dt>amount</dt><dd>{a.t} ETH</dd></div>
              <div><dt>stage</dt><dd>{step === 'final' ? 'final' : `${stage + 1} of 4 · ${STAGES[stage]}`}</dd></div>
              <div><dt>vault counts</dt><dd>{step === 'final' ? `${(2 + Number(a.t)).toFixed(4)} ETH` : '2.0000 ETH · the pending amount is not counted'}</dd></div>
            </dl>
            {step === 'final' && <button type="button" className="chip" onClick={() => { setStep('choose'); setStage(0); }}>Run again</button>}
          </Receipt>
        )}
      </div>
    </div>
  );
}
