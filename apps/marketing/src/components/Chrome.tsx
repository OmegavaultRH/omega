import { useEffect, useRef, useState } from 'react';
import { Button } from '@omega/design';
import { OmegaMark } from '@omega/design/glass';
import { ThemeToggle } from '../lib/theme.tsx';
import { APP_URL, DOCS_URL, TELEGRAM_URL, X_URL } from '../config.ts';
import { Link, useRouter } from '../lib/router.tsx';
import { useMotion } from '../lib/motion.tsx';
import { CHAPTERS } from '../content/chapters.ts';
import { PRODUCTS } from '../content/products.ts';
import { omegaToken, ponsTokenUrl } from '../lib/domain.ts';

export function LaunchApp({ className = 'om-btn om-btn--ink' }: { className?: string }) {
  return (
    <a className={className} href={APP_URL} rel="noopener">
      <span className="launch-txt">Open the app</span> <span className="om-btn__arrow" aria-hidden="true">→</span>
    </a>
  );
}

export function Brand() {
  return (
    <Link to="/" className="brand" aria-label="Omega by HoodLock, home">
      <span className="brand-tile"><OmegaMark size={19} /></span>
      <span className="brand-word">OMEGA</span>
      <span className="brand-by">by HoodLock</span>
    </Link>
  );
}

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="currentColor">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function TelegramIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="currentColor">
      <path d="M21.94 4.3 18.7 19.6c-.24 1.08-.88 1.34-1.78.84l-4.93-3.63-2.38 2.29c-.26.26-.48.48-.99.48l.35-5.02 9.14-8.26c.4-.35-.09-.55-.61-.2L6.2 13.2 1.33 11.68c-1.06-.33-1.08-1.06.22-1.57L20.6 2.77c.88-.32 1.65.2 1.34 1.53z" />
    </svg>
  );
}

/** The official X and Telegram accounts, as icon buttons. */
export function Socials({ className = 'mk-iconbtn nav-social' }: { className?: string }) {
  return (
    <>
      <a className={className} href={X_URL} target="_blank" rel="noopener noreferrer" aria-label="Omega on X" title="Omega on X"><XIcon /></a>
      <a className={className} href={TELEGRAM_URL} target="_blank" rel="noopener noreferrer" aria-label="Omega on Telegram" title="Omega on Telegram"><TelegramIcon /></a>
    </>
  );
}

export function MotionToggle() {
  const { motion, systemReduced, setMotion } = useMotion();
  return (
    <button type="button" className="motion-toggle mk-iconbtn" aria-pressed={motion} onClick={() => setMotion(!motion)} disabled={systemReduced}
      title={systemReduced ? 'Your system asks for reduced motion' : undefined}>
      <i aria-hidden="true" /><span className="mt-label">Motion {systemReduced ? 'off · system' : motion ? 'on' : 'off'}</span>
    </button>
  );
}

/** Flat index: every route reachable in one step (the object is never the only navigation). */
function IndexOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { path } = useRouter();
  useEffect(() => { if (open) ref.current?.querySelector<HTMLElement>('a,button')?.focus(); }, [open]);
  useEffect(() => { onClose(); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && ref.current) {
        const f = [...ref.current.querySelectorAll<HTMLElement>('a,button')];
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    };
    addEventListener('keydown', k);
    document.body.style.overflow = 'hidden';
    return () => { removeEventListener('keydown', k); document.body.style.overflow = ''; };
  }, [open, onClose]);
  return (
    <div className="index-overlay" role="dialog" aria-modal="true" aria-label="Site index" hidden={!open} ref={ref} id="site-index">
      <div className="index-scrim" aria-hidden="true" onClick={onClose} />
      <div className="index-panel">
      <div className="col">
        <p className="micro muted idx-h">Chapters</p>
        <ol>
          {CHAPTERS.map((c) => (
            <li key={c.id}><Link to={c.href} onClick={onClose}><span className="n">{c.no}</span><span className="t">{c.title}</span><span className="n">{c.kind}</span></Link></li>
          ))}
        </ol>
      </div>
      <div className="col small">
        <p className="micro muted idx-h">Products</p>
        <ol>
          {PRODUCTS.map((p) => (
            <li key={p.id}><Link to={`/products/${p.id}`} onClick={onClose}><span className="n">{p.no}</span><span className="t">{p.name}</span><span className="n">→</span></Link></li>
          ))}
        </ol>
        <p className="micro muted idx-h idx-h--gap">Also</p>
        <ol>
          <li><Link to="/token" onClick={onClose}><span className="n">·</span><span className="t">$OMEGA token</span><span className="n">→</span></Link></li>
          <li><a href={APP_URL} rel="noopener" onClick={onClose}><span className="n">·</span><span className="t">Open the app</span><span className="n">→</span></a></li>
          <li><a href={X_URL} target="_blank" rel="noopener noreferrer" onClick={onClose}><span className="n">·</span><span className="t">X · @OmegaVault_</span><span className="n">↗</span></a></li>
          <li><a href={TELEGRAM_URL} target="_blank" rel="noopener noreferrer" onClick={onClose}><span className="n">·</span><span className="t">Telegram · t.me/omegavault</span><span className="n">↗</span></a></li>
          <li><Link to="/status" onClick={onClose}><span className="n">·</span><span className="t">Status</span><span className="n">→</span></Link></li>
          <li><Link to="/legal/privacy" onClick={onClose}><span className="n">·</span><span className="t">Legal</span><span className="n">→</span></Link></li>
        </ol>
      </div>
      <Button variant="outline" size="sm" className="close" onClick={onClose}>Close <kbd className="mk-kbd" aria-hidden="true">Esc</kbd></Button>
      </div>
    </div>
  );
}

/** Sets html[data-scrolled] once the page leaves the top, so the header gets its paper ground and rule. One passive
 *  listener, one attribute write per state change; no rAF. */
function useScrolledFlag() {
  useEffect(() => {
    const el = document.documentElement;
    let last = '';
    const on = () => { const v = window.scrollY > 8 ? 'yes' : 'no'; if (v !== last) { last = v; el.dataset.scrolled = v; } };
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
}

/** Set once $OMEGA is launched (packages/domain OMEGA_TOKEN): the header then links straight to its Pons page. */
const OMEGA = omegaToken();

export function Chrome() {
  const [open, setOpen] = useState(false);
  useScrolledFlag();
  return (
    <>
      <header className="chrome">
        <div className="chrome-bar">
        <div className="chrome-tl"><Brand /></div>
        <nav className="chrome-tr" aria-label="Primary">
          <Link to="/products/vaults" className="pq-pill" aria-label="Post-quantum vaults: ML-DSA-65 signatures, verified on-chain">
            <i aria-hidden="true" /><span className="pq-k">Post-quantum vaults</span><span className="pq-v">ML-DSA-65</span>
          </Link>
          {OMEGA ? (
            <a className="nav-link nav-buy" href={ponsTokenUrl(OMEGA.address)} target="_blank" rel="noopener noreferrer">Buy $OMEGA</a>
          ) : (
            <Link to="/token" className="nav-link ext-link">$OMEGA</Link>
          )}
          <button type="button" className="nav-link nav-index" aria-haspopup="dialog" aria-expanded={open} aria-controls="site-index" onClick={() => setOpen(true)}><span className="nav-index__ic" aria-hidden="true"><i /><i /><i /><i /></span>Index</button>
          <Socials />
          <span className="nav-sep" aria-hidden="true" />
          <ThemeToggle />
          <MotionToggle />
          <LaunchApp />
        </nav>
        </div>
      </header>
      <IndexOverlay open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="page footer-slab rv">
        <div className="colophon">
          <Brand />
          <p>Quantum-ready custody. Post-quantum vault authorization, private pools and screening before you sign. Non-custodial throughout.</p>
          <p>Omega’s core contracts are live on Robinhood Chain. This website never touches your funds; every transaction is signed in your own wallet after a review. $OMEGA launches on Pons; only the address on the $OMEGA page is official.</p>
        </div>
        <nav aria-label="Products"><h2>Products</h2><ul>{PRODUCTS.map((p) => <li key={p.id}><Link to={`/products/${p.id}`}>{p.name}</Link></li>)}</ul></nav>
        <nav aria-label="Transparency"><h2>Transparency</h2><ul>
          <li><Link to="/token">$OMEGA token</Link></li><li><Link to="/proof">Proof Machine</Link></li><li><Link to="/trust">Trust &amp; security</Link></li><li><Link to="/status">Status</Link></li><li><Link to="/lab">Privacy Lab</Link></li>
        </ul></nav>
        <nav aria-label="Docs"><h2>Docs</h2><ul>
          <li><a href={APP_URL} rel="noopener">Open the app</a></li><li><a href={DOCS_URL} rel="noopener">Documentation</a></li><li><Link to="/trust#source">Source code</Link></li><li><a href={X_URL} target="_blank" rel="noopener noreferrer">X (@OmegaVault_)</a></li><li><a href={TELEGRAM_URL} target="_blank" rel="noopener noreferrer">Telegram</a></li><li><Link to="/trust#contact">Contact</Link></li><li><Link to="/trust#disclosure">Security disclosure</Link></li>
        </ul></nav>
        <nav aria-label="Legal"><h2>Legal</h2><ul>
          <li><Link to="/privacy-policy">Privacy policy</Link></li><li><Link to="/terms">Terms</Link></li><li><Link to="/legal/risk">Risk</Link></li><li><Link to="/legal/rewards">Rewards disclosure</Link></li>
        </ul></nav>
      </div>
    </footer>
  );
}
