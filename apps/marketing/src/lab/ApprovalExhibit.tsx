import { useState } from 'react';
import { FindingNote, TxReview, Button } from '@omega/design';

type Outcome = null | 'exact' | 'unlimited' | 'rejected';

/** E2: a synthetic site asks for an unlimited USDG approval; screening explains it; the visitor decides. */
export function ApprovalExhibit({ onFinish }: { onFinish: () => void }) {
  const [exact, setExact] = useState(false);
  const [expires] = useState(() => Date.now() + 15 * 60_000);
  const [reviewed, setReviewed] = useState(true);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [opened, setOpened] = useState(false);
  const amount = exact ? '250.000000 USDG (exact)' : 'Unlimited USDG (2²⁵⁶ − 1)';
  const end = (o: Outcome) => { setOutcome(o); onFinish(); };
  if (outcome) {
    return (
      <div className="ex-outcome" role="status">
        <p className="ex-q">{outcome === 'exact' ? 'Approved exactly 250 USDG (simulated).' : outcome === 'rejected' ? 'Rejected. Nothing was signed.' : 'Approved unlimited USDG (simulated).'}</p>
        <p>{outcome === 'exact' ? 'The spender can move at most 250 USDG, once. That is all the swap needed.'
          : outcome === 'rejected' ? 'The site gets no allowance. You can approve an exact amount later if you still want the swap.'
          : 'The spender can now move all your USDG, at any time, until you revoke it. Revoking is a separate transaction you sign in your wallet.'}</p>
        <button type="button" className="chip" onClick={() => { setOutcome(null); setExact(false); setReviewed(true); setOpened(false); }}>Try again</button>
      </div>
    );
  }
  return (
    <div className="ex-approval">
      <div className="ex-site" aria-label="Synthetic site request">
        <p className="micro">swap.example · synthetic site</p>
        <p className="ex-q">“Approve USDG to continue.”</p>
        {!opened && <Button variant="ink" arrow onClick={() => setOpened(true)}>Review the request</Button>}
      </div>
      {opened && (
      <TxReview demo action="Approve USDG" origin="swap.example (synthetic)" account="Demo wallet 0xa11ce…a11ce (demo address)" chain="Simulation · no network"
        recipient="Spender 0xbad0…0bad · demo address · unverified" amount={amount} balanceChange={[{ label: 'USDG', value: 'No change now. The spender may move it later' }]}
        permissions={[exact ? 'USDG allowance: 250.000000 to 0xbad0…0bad' : 'USDG allowance: unlimited to 0xbad0…0bad']}
        feeProvider="Not applicable" feeNetwork="None (simulation)" feeOmega="None. Screening is free" slippage="Not applicable" minReceived="Not applicable"
        signingMethod="Simulated wallet signature. Nothing is signed" expiresAt={expires}
        materialChanges={!reviewed ? [{ field: 'Amount', from: 'Unlimited', to: '250.000000 USDG' }] : undefined}
        onReviewed={() => setReviewed(true)}
        onReject={() => end('rejected')} onAuthorize={() => end(exact ? 'exact' : 'unlimited')}>
        {!exact && (
          <FindingNote n={1} severity="high" title="Unlimited approval to an unverified spender"
            evidence={[
              { kind: 'confirmed', text: 'Amount is 2²⁵⁶ − 1, the maximum: the spender could move every USDG you hold, now or later.' },
              { kind: 'heuristic', text: 'The spender is not in your address book and has no verified label.' },
            ]}
            source="Local decode · simulation"
            actions={[{ label: 'Change to exactly 250 USDG', kind: 'primary', onClick: () => { setExact(true); setReviewed(false); } }]}
            note="Revoking an allowance later needs a separate wallet signature." />
        )}
      </TxReview>
      )}
    </div>
  );
}
