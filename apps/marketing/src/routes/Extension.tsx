import { APP_URL } from '../config.ts';
import { Link } from '../lib/router.tsx';

/**
 * /extension: kept so old links still land somewhere useful. The wallet now lives in the web app
 * (app.omegavault.tech); this page points there. The one "coming soon" mention of the browser extension on the site
 * is the small note at the bottom.
 */
const STEPS = [
  { no: '01', t: 'Open the app', d: 'Go to app.omegavault.tech in your browser. Nothing to download, nothing to install.' },
  { no: '02', t: 'Create or import a wallet', d: 'Create a new wallet with a recovery phrase, or import one you already have. Or connect the wallet you already use.' },
  { no: '03', t: 'Review, then sign', d: 'Every transaction is checked and shown in full before you approve it. Nothing moves until you do.' },
];

export default function WalletPage() {
  return (
    <div className="page page-top ext-page">
      <div className="kicker"><span className="micro">Omega wallet</span><span className="micro muted">In your browser</span></div>
      <div className="ext-hero">
        <div>
          <h1 className="display ext-title">Your wallet, right in the browser.</h1>
          <p className="lede">Create a wallet right in your browser, nothing to install. Your keys are encrypted with your password and stay in this browser. They are never sent to Omega’s servers.</p>
          <div className="hero-cta">
            <a className="om-btn om-btn--ink" href={APP_URL} rel="noopener">Open the app <span className="om-btn__arrow" aria-hidden="true">→</span></a>
          </div>
        </div>
      </div>

      <section className="ext-sec" aria-labelledby="how-h">
        <h2 id="how-h" className="title">How it works</h2>
        <ul className="ext-use">{STEPS.map((s) => <li key={s.no}><span className="micro">{s.no}</span><h3>{s.t}</h3><p>{s.d}</p></li>)}</ul>
        <p className="muted">Write your recovery phrase down and keep it offline. Omega never asks you to send your recovery phrase or private key to anyone. How we handle data: <Link to="/privacy-policy">Privacy policy</Link> · <Link to="/products/wallet-security">Wallet Security</Link>.</p>
        <p className="micro muted ext-soon">Browser extension · Coming soon</p>
      </section>
    </div>
  );
}
