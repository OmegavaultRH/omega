import { useEffect, useRef, useState } from 'react';
import { LaunchApp } from '../components/Chrome.tsx';
import { useInView, useMotion } from '../lib/motion.tsx';
import { useRouter } from '../lib/router.tsx';
import { OmegaCore, type BezelStop } from '../scenes/OmegaCore.tsx';
import { CHAPTERS } from '../content/chapters.ts';
import { Avail } from '../components/Availability.tsx';

const STOPS: BezelStop[] = CHAPTERS.filter((c) => c.id !== 'arrival').map((c) => ({ id: c.id, no: c.no, label: c.short, href: c.href }));

/** Nº 001 Arrival: headline, CTAs (available immediately), and the Omega core. */
export function Arrival() {
  const { motion } = useMotion();
  const { navigate } = useRouter();
  const ref = useRef<HTMLElement>(null);
  const h1 = useRef<HTMLHeadingElement>(null);
  const near = useInView(ref, '0px 0px 0px 0px');
  const [progress, setProgress] = useState(0);

  // scroll drives the print: the core settles while the hero scrolls away (not pinned, so scrolling keeps its speed)
  useEffect(() => {
    if (!near) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const el = ref.current; if (!el) return;
      const r = el.getBoundingClientRect();
      const span = Math.max(1, r.height - innerHeight);
      const v = Math.min(1, Math.max(0, -r.top / (span > 80 ? span : innerHeight * 0.6)));
      setProgress(Math.round(v * 200) / 200);
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(measure); };
    measure();
    addEventListener('scroll', on, { passive: true });
    return () => { removeEventListener('scroll', on); if (raf) cancelAnimationFrame(raf); };
  }, [near]);


  // the outlined line has a second printing plate that drifts with the pointer (misregistration)
  useEffect(() => {
    if (!motion) { h1.current?.style.removeProperty('--mx'); h1.current?.style.removeProperty('--my'); return; }
    let raf = 0, ex = 0, ey = 0;
    const on = (e: PointerEvent) => {
      ex = e.clientX / innerWidth - 0.5; ey = e.clientY / innerHeight - 0.5;
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        h1.current?.style.setProperty('--mx', (5 - ex * 16).toFixed(1) + 'px');
        h1.current?.style.setProperty('--my', (5 - ey * 10).toFixed(1) + 'px');
      });
    };
    addEventListener('pointermove', on, { passive: true });
    return () => { removeEventListener('pointermove', on); if (raf) cancelAnimationFrame(raf); };
  }, [motion]);


  return (
    <section id="arrival" ref={ref} className={`arrival ${motion ? 'is-pinned' : ''}`} aria-labelledby="arrival-h">
      <div className="arrival-pin">
        <div className="arrival-grid page">
          <div className="arrival-copy">
            <div className="kicker"><span className="micro kicker-tag"><i aria-hidden="true" />Nº 001 · Arrival</span><span className="micro muted">Live on Robinhood Chain</span></div>
            <h1 id="arrival-h" ref={h1} className="display hero-title"><span>Quantum-ready</span><span className="plate" data-text="custody.">custody.</span></h1>
            <p className="lede hero-support">Your assets. Your rules. Post-quantum vaults and private pools for digital assets.</p>
            <div className="hero-hook" role="group" aria-label="What sets Omega apart">
              <p className="hook-line">A quantum computer could one day forge your wallet&rsquo;s signature. <strong>It still couldn&rsquo;t move your vault.</strong></p>
              <ul className="hook-list">
                <li>
                  <a href="/products/vaults" onClick={(e) => { e.preventDefault(); navigate('/products/vaults'); }}>
                    <span className="hook-tag micro">PQ · 01</span>
                    <span className="hook-t">Vaults that only move with a post-quantum signature</span>
                    <span className="hook-m micro muted">ML-DSA-65 · FIPS 204 · verified on-chain · <Avail id="pq-vault" /></span>
                    <span className="om-btn__arrow" aria-hidden="true">→</span>
                  </a>
                </li>
                <li>
                  <a href="/products/quantum-privacy-pools" onClick={(e) => { e.preventDefault(); navigate('/products/quantum-privacy-pools'); }}>
                    <span className="hook-tag micro">ZK · 04</span>
                    <span className="hook-t">Privacy pools where every spend also needs a post-quantum key</span>
                    <span className="hook-m micro muted">Zero-knowledge proof + ML-DSA spend signature · <Avail id="quantum-privacy-pools" /></span>
                    <span className="om-btn__arrow" aria-hidden="true">→</span>
                  </a>
                </li>
              </ul>
            </div>
            <div className="hero-cta">
              <LaunchApp className="om-btn om-btn--ink" />
              <a className="om-btn om-btn--outline" href="#mechanics" onClick={(e) => { e.preventDefault(); navigate('/#mechanics'); }}>Explore Omega <span className="om-btn__arrow" aria-hidden="true">↓</span></a>
              <a className="om-btn om-btn--outline" href="/token" onClick={(e) => { e.preventDefault(); navigate('/token'); }}>$OMEGA <span className="om-btn__arrow" aria-hidden="true">→</span></a>
            </div>
            <p className="micro muted hero-note">Create a wallet right in your browser, nothing to install. Or connect the wallet you already use.</p>
          </div>
          <div className="arrival-core">
            <OmegaCore progress={progress} stops={STOPS} onNavigate={(h) => navigate(h)} />
          </div>
        </div>
      </div>
    </section>
  );
}
