import { Suspense, lazy, useEffect, useState } from 'react';
import { Button, Field, Row, RuledList, useReducedMotion } from '@omega/design';
import { OmegaLogo } from '../logo.tsx';
import { Icon } from '../kit.tsx';
import { featureLevel } from '../parts.tsx';
import { isAddress } from 'viem';
import { send } from '../lib/client.ts';

type Step = 'reveal' | 'limits' | 'choose' | 'watch' | 'create' | 'import';

const WalletNew = lazy(() => import('./Wallet.tsx').then((m) => ({ default: m.WalletNew })));
const WalletImport = lazy(() => import('./Wallet.tsx').then((m) => ({ default: m.WalletImport })));

export function Onboarding({ compact }: { compact?: boolean }) {
  const reduced = useReducedMotion();
  const [step, setStep] = useState<Step>(reduced ? 'limits' : 'reveal');
  useEffect(() => {
    if (step !== 'reveal') return;
    const t = window.setTimeout(() => setStep('limits'), 1400);
    return () => window.clearTimeout(t);
  }, [step]);
  const finish = () => void send('onboarding.complete', { choice: 'watch' });

  return (
    <div className={`x-onb ${compact ? 'is-compact' : 'is-full'}`} data-step={step}>
      {step === 'reveal' ? (
        <section className="x-reveal" aria-label="Omega">
          <div className="x-reveal__mark">
            <OmegaLogo size={compact ? 92 : 128} title="OMEGA" assemble />
          </div>
          <p className="x-reveal__word">OMEGA</p>
          <p className="x-reveal__line">See what's safe before you sign.</p>
          <button type="button" className="x-skip" onClick={() => setStep('limits')}>
            Skip <kbd className="om-kbd">Esc</kbd>
          </button>
          <SkipOnEsc onSkip={() => setStep('limits')} />
        </section>
      ) : null}

      {step === 'limits' ? (
        <section className="x-onb__sec" aria-labelledby="onb-limits">
          <OmegaLogo size={34} />
          <h1 className="x-display" id="onb-limits">Your wallet, with a safety check built in</h1>
          <div className="x-canrow">
            <div className="g-card">
              <h2 className="g-h2">Omega can</h2>
              <ul className="x-ticks">
                <li>Keep your wallet on this computer, locked with your password.</li>
                <li>Send, swap, bridge and sign for websites. You see every detail and fee first.</li>
                <li>Warn you about risky permissions, look-alike addresses and fake sites.</li>
                <li>Send privately and keep money in the Omega Vault{featureLevel('privacy-pools') === 'live' && featureLevel('pq-vault') === 'live' ? '' : ' (launching soon)'}.</li>
              </ul>
            </div>
            <div className="g-card">
              <h2 className="g-h2">Omega can't</h2>
              <ul className="x-ticks is-cannot">
                <li>See your password or your secret words. Only you have them.</li>
                <li>Get your money back if you lose your secret words.</li>
                <li>See or stop what other wallet extensions sign.</li>
                <li>Undo a transaction after it is sent.</li>
              </ul>
            </div>
          </div>
          <div className="x-onb__act">
            <Button variant="ink" onClick={() => setStep('choose')} autoFocus>
              Continue
            </Button>
          </div>
        </section>
      ) : null}

      {step === 'choose' ? (
        <section className="x-onb__sec" aria-labelledby="onb-choose">
          <h1 className="x-display" id="onb-choose">How do you want to start?</h1>
          <ol className="x-choices">
            <li>
              <button type="button" className="x-choice x-choice--ink" onClick={() => setStep('create')}>
                <span className="x-choice__n"><Icon name="plus" /></span>
                <span className="x-choice__t">
                  <b>Create a new wallet</b>
                  <small>Omega makes 24 secret words for you. Takes a minute.</small>
                </span>
                <Icon name="chevron" size={14} />
              </button>
            </li>
            <li>
              <button type="button" className="x-choice" onClick={() => setStep('import')}>
                <span className="x-choice__n"><Icon name="key" /></span>
                <span className="x-choice__t">
                  <b>I already have a wallet</b>
                  <small>Bring it with your recovery words or a private key.</small>
                </span>
                <Icon name="chevron" size={14} />
              </button>
            </li>
            <li>
              <button type="button" className="x-choice" onClick={() => setStep('watch')}>
                <span className="x-choice__n"><Icon name="eye" /></span>
                <span className="x-choice__t">
                  <b>Add my address</b>
                  <small>Only watch: see balances and risks. Nothing can be moved.</small>
                </span>
                <Icon name="chevron" size={14} />
              </button>
            </li>
            <li>
              <button type="button" className="x-choice" onClick={() => void send('onboarding.complete', { choice: 'demo' })}>
                <span className="x-choice__n"><Icon name="spark" /></span>
                <span className="x-choice__t">
                  <b>Explore the demo</b>
                  <small>Practice with made-up numbers. Nothing real can happen.</small>
                </span>
                <Icon name="chevron" size={14} />
              </button>
            </li>
          </ol>
          <Permissions />
        </section>
      ) : null}

      {step === 'create' || step === 'import' ? (
        <Suspense fallback={<p className="x-loading">Loading…</p>}>
          <div className="x-onb__act" style={{ justifyContent: 'flex-start', marginTop: 0, marginBottom: 8 }}>
            <button type="button" className="x-back" onClick={() => setStep('choose')} aria-label="Back">
              <Icon name="back" size={18} />
            </button>
          </div>
          {step === 'create' ? <WalletNew embedded onDone={finish} /> : <WalletImport embedded onDone={finish} />}
        </Suspense>
      ) : null}

      {step === 'watch' ? <WatchForm onBack={() => setStep('choose')} /> : null}
    </div>
  );
}

function SkipOnEsc({ onSkip }: { onSkip: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') onSkip();
    };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [onSkip]);
  return null;
}

function Permissions() {
  return (
    <details className="x-perm">
      <summary>
        <span className="x-micro">What Omega can access</span> Only its own storage. No websites unless you allow one.
      </summary>
      <RuledList dense>
        <Row label="Storage" value="Your settings, addresses, your wallet and device key (locked with your password) and transaction status. Stays on this device." data={false} />
        <Row label="Side panel" value="Lets you keep Omega open next to a page." data={false} />
        <Row label="Timers" value="Locks Omega when you're away and checks on transactions you sent." data={false} />
        <Row label="Websites" value="None when you install. To use Omega with a site, you allow that one site. You can take it back any time." data={false} />
      </RuledList>
    </details>
  );
}

export function WatchForm({ onBack, onDone }: { onBack?: () => void; onDone?: () => void }) {
  const [addr, setAddr] = useState('');
  const [label, setLabel] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const trimmed = addr.trim();
  const valid = isAddress(trimmed, { strict: true });
  const mixedBad = /^0x[0-9a-fA-F]{40}$/.test(trimmed) && !valid;
  const submit = async () => {
    setErr(null);
    try {
      await send('watch.set', { address: trimmed, ...(label.trim() ? { label: label.trim() } : {}) });
      await send('onboarding.complete', { choice: 'watch' });
      onDone?.();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <section className="x-onb__sec" aria-labelledby="onb-watch">
      <h1 className="x-display" id="onb-watch">Watch an address</h1>
      <p className="x-lede">Paste an address to see its balances and risks. Watching only looks: nothing can be moved from a watched address.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void submit();
        }}
      >
        <Field label="Address" hint="Starts with 0x. We check it for typos." error={mixedBad ? 'This address has a typo (the capital letters don\'t match). Copy it again.' : trimmed && !/^0x[0-9a-fA-F]{40}$/.test(trimmed) ? 'This is not a wallet address' : err ?? undefined}>
          {(p) => <input {...p} className="om-input om-data" value={addr} onChange={(e) => setAddr(e.target.value)} spellCheck={false} autoComplete="off" placeholder="0x" />}
        </Field>
        <Field label="Label" hint="Optional nickname, only saved on this device">
          {(p) => <input {...p} className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />}
        </Field>
        <div className="x-onb__act">
          {onBack ? (
            <Button variant="outline" onClick={onBack}>
              Back
            </Button>
          ) : null}
          <Button variant="ink" type="submit" arrow disabled={!valid}>
            Watch address
          </Button>
        </div>
      </form>
    </section>
  );
}
