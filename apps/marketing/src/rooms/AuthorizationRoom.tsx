import { useMemo, useState } from 'react';
import { ProofTape, Receipt, Stamp, type TapeEvent, Button } from '@omega/design';
import { keccakText, short } from '../lib/hash.ts';

type Sig = { by: 'device' | 'wallet'; digest: string } | null;

/**
 * Room 01: the device key signs the exact payload; the classical wallet key has no authority over the vault.
 * Simulation: the digest is a real keccak256 of an illustrative encoding; no key exists and nothing is signed.
 */
export function AuthorizationRoom() {
  const [amount, setAmount] = useState('250.000000');
  const [sig, setSig] = useState<Sig>(null);
  const [tape, setTape] = useState<TapeEvent[]>([]);
  const payload = useMemo(() => ({
    action: 'TRANSFER', vault: '0x7a017…7a01 (demo address)', asset: 'USDG', amount, to: '0xb0b00000…00000b0b (demo address)', nonce: '7', expiry: '14:15 UTC', chain: '4663',
  }), [amount]);
  const digest = useMemo(() => keccakText(JSON.stringify(payload)), [payload]);
  const print = (label: string, stage: TapeEvent['stage']) => setTape((t) => [...t, { id: String(t.length), time: `#${t.length + 1}`, label, stage }].slice(-4));

  const signDevice = () => { setSig({ by: 'device', digest }); print(`Device key signs digest ${short(digest)} (ML-DSA-65, simulated).`, 'info'); };
  const signWallet = () => { setSig({ by: 'wallet', digest }); print('Wallet key signs the same digest (ECDSA, simulated).', 'info'); };
  const submit = () => {
    if (!sig) return print('Nothing to submit: no signature yet.', 'unknown');
    if (sig.by === 'wallet') return print('Vault rejects: only ML-DSA-65 signatures from enrolled devices count. The wallet key has no authority here.', 'finding');
    if (sig.digest !== digest) return print('Vault rejects: the signature covers a different payload. The amount changed after signing.', 'finding');
    print('Vault accepts (simulated): signature valid for this exact payload.', 'final');
  };
  const sigState = !sig ? 'none' : sig.by === 'wallet' ? 'wallet' : sig.digest === digest ? 'valid' : 'stale';

  return (
    <div className="room-grid">
      <div>
        <Receipt title="Vault action · payload" stamp={<span className="sim-stamp">Simulation</span>} aria-label="Payload to sign">
          <dl className="rows">
            {Object.entries(payload).map(([k, v]) => (
              <div key={k}><dt>{k}</dt><dd>{k === 'amount'
                ? <label className="inline-input"><span className="sr-only">Amount (edit to see the digest change)</span><input value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, '').slice(0, 14))} /> USDG</label>
                : v}</dd></div>
            ))}
            <div className="row-digest"><dt>digest</dt><dd>{digest}</dd></div>
          </dl>
          <p className="room-fine muted">Digest: keccak256 of an illustrative encoding. The real vault uses typed EIP-712-style encoding (docs/key-lifecycle.md).</p>
        </Receipt>
      </div>
      <div className="room-side">
        <p className="room-q">Who can move this vault?</p>
        <div className="signers">
          <button type="button" className={`signer ${sig?.by === 'device' ? 'is-on' : ''}`} onClick={signDevice}>
            <span className="signer-k micro">Enrolled device</span>
            <span className="signer-n">Sign with device key</span>
            <span className="micro muted">ML-DSA-65 · post-quantum · held on the device</span>
          </button>
          <button type="button" className={`signer signer-open ${sig?.by === 'wallet' ? 'is-on' : ''}`} onClick={signWallet}>
            <span className="signer-k micro">Ordinary wallet</span>
            <span className="signer-n">Sign with wallet key</span>
            <span className="micro muted">ECDSA · the key you already use</span>
          </button>
        </div>
        <div className="sig-state" aria-live="polite">
          {sigState === 'none' && <Stamp kind="unknown" detail="no signature" />}
          {sigState === 'valid' && <Stamp kind="pending" detail="signed · not submitted" />}
          {sigState === 'stale' && <><span className="signal-n">!</span> <span>Signature no longer matches: the payload changed.</span></>}
          {sigState === 'wallet' && <><span className="signal-n">!</span> <span>Wallet signature: the vault does not accept this scheme.</span></>}
        </div>
        <Button variant="ink" arrow onClick={submit}>Submit to vault</Button>
        <p className="room-hint muted">Try it: sign with the device, then change the amount and submit again.</p>
        <ProofTape title="Vault log" meta="Simulated" events={tape} emptyText="Nothing submitted." />
      </div>
    </div>
  );
}
