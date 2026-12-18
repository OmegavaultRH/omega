import { useState } from 'react';
import { Receipt, Stamp } from '@omega/design';
import { Link } from '../lib/router.tsx';
import { TokenGlyph } from '../components/TokenGlyph.tsx';

type Kind = 'swap' | 'pool';

const PRINTED: Record<Kind, [string, string][]> = {
  swap: [['chain', '4663'], ['asset', 'USDG'], ['amount', '1,000,003 base units'], ['product', 'swap'], ['receipt id', 'r-000184'], ['block', '1,284,331'], ['tx', '0x51a7…0000'], ['status', 'settled']],
  pool: [['chain', '4663'], ['asset', 'USDG'], ['amount', '3,120,000 base units'], ['product', 'privacy pool · daily aggregate'], ['receipt id', 'r-000185'], ['block', '1,291,880'], ['tx', '0x9e2b…0000'], ['status', 'settled']],
};
const WITHHELD: Record<Kind, string[]> = {
  swap: ['Anything beyond the public transaction itself', 'IP address, device or account data', 'A profile of your other activity'],
  pool: ['Which withdrawals paid the fees', 'Any note, label, commitment or nullifier', 'Any depositor or recipient address', 'Per-user amounts'],
};

/** Room 05: proof visibility. What the transparency record prints for a fee, and what it never prints. */
export function ProofRoom() {
  const [kind, setKind] = useState<Kind>('swap');
  return (
    <div className="room-grid">
      <div className="proof-pair">
        <Receipt title={`Revenue receipt · ${kind === 'swap' ? 'swap fee' : 'pool fees'}`} stamp={<Stamp kind="demo" />} aria-label="Printed fields">
          <dl className="rows">{PRINTED[kind].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{k === 'asset' ? <><TokenGlyph symbol={v} /> {v}</> : v}</dd></div>)}</dl>
        </Receipt>
        <section className="withheld" aria-label="Never printed">
          <p className="micro">Never printed</p>
          <ul>{WITHHELD[kind].map((w) => <li key={w}><i aria-hidden="true" /><span>{w}</span></li>)}</ul>
        </section>
      </div>
      <div className="room-side">
        <p className="room-q">What does proof reveal?</p>
        <div className="x-steps" role="radiogroup" aria-label="Fee source">
          <button type="button" className="chip" role="radio" aria-checked={kind === 'swap'} onClick={() => setKind('swap')}>Swap fee</button>
          <button type="button" className="chip" role="radio" aria-checked={kind === 'pool'} onClick={() => setKind('pool')}>Privacy pool fees</button>
        </div>
        <p>Every Omega fee is printed with its chain, asset, exact amount, product, block and transaction, so anyone can check the 40 / 50 / 10 split against the chain.</p>
        <p>{kind === 'pool' ? 'Privacy pool fees are forwarded in aggregate. The call that delivers them carries no note, label or depositor, by design, so the record cannot be used to link people.' : 'A swap fee is printed per receipt. It points at a public transaction, which already shows its sender; the record adds nothing about you.'}</p>
        <Link to="/proof" className="om-btn om-btn--outline">Open the Proof Machine <span className="om-btn__arrow" aria-hidden="true">→</span></Link>
      </div>
    </div>
  );
}
