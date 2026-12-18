import { useEffect, useRef, useState } from 'react';
import { Chapter } from '../components/Chapter.tsx';
import { Avail, feature } from '../components/Availability.tsx';
import { ProductFigure } from '../components/ProductFigure.tsx';
import { PRODUCTS, type Product } from '../content/products.ts';
import { useInView, useMotion } from '../lib/motion.tsx';
import { Link } from '../lib/router.tsx';

function Stage({ p }: { p: Product }) {
  return (
    <article className="sr-stage" aria-labelledby={`sr-${p.id}`} key={p.id}>
      <header className="sr-head">
        <p className="micro muted">{p.no} / 09</p>
        <h3 id={`sr-${p.id}`} className="display sr-name">{p.name}</h3>
        {p.qualifier ? <p className="sr-qual micro">{p.qualifier}</p> : null}
        <p className="sr-line">{p.line}</p>
      </header>
      <div className="sr-figure"><ProductFigure kind={p.figure} /></div>
      <div className="sr-cols">
        <section><h4 className="micro">Why it matters</h4><p>{p.useCase}</p></section>
        <section><h4 className="micro">How it works</h4><p>{p.mechanism[0]}</p></section>
        <section><h4 className="micro">Constraint</h4><p>{p.constraints[0]}</p></section>
      </div>
      <footer className="sr-foot">
        <ul className="sr-avail" aria-label="Availability, from the feature registry">
          {p.featureIds.map((id) => <li key={id}><span className="sr-fname">{feature(id)?.name}</span> <Avail id={id} /></li>)}
        </ul>
        <Link className="om-btn om-btn--outline" to={`/products/${p.id}`}>Full page <span className="om-btn__arrow" aria-hidden="true">→</span></Link>
      </footer>
    </article>
  );
}

/**
 * Nº 005: nine products told one at a time. On wide screens with motion, scrolling advances the stage
 * (one product per ~60 vh); the index on the left is always a direct, keyboard-reachable route.
 */
export function Showroom() {
  const { motion } = useMotion();
  const ref = useRef<HTMLDivElement>(null);
  const near = useInView(ref, '10% 0px 10% 0px');
  const [wide, setWide] = useState(() => matchMedia('(min-width: 1000px)').matches);
  const [sel, setSel] = useState(0);
  const scrolly = wide && motion;
  useEffect(() => {
    const mq = matchMedia('(min-width: 1000px)');
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  useEffect(() => {
    if (!scrolly || !near) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const el = ref.current; if (!el) return;
      const r = el.getBoundingClientRect();
      const p = Math.min(0.9999, Math.max(0, -r.top / Math.max(1, r.height - innerHeight)));
      setSel(Math.floor(p * PRODUCTS.length));
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(measure); };
    measure();
    addEventListener('scroll', on, { passive: true });
    return () => { removeEventListener('scroll', on); if (raf) cancelAnimationFrame(raf); };
  }, [scrolly, near]);
  const pick = (i: number) => {
    if (scrolly && ref.current) {
      const r = ref.current.getBoundingClientRect();
      const span = r.height - innerHeight;
      scrollTo({ top: scrollY + r.top + span * ((i + 0.5) / PRODUCTS.length), behavior: 'auto' });
    }
    setSel(i);
  };
  const p = PRODUCTS[sel]!;
  return (
    <Chapter id="showroom" no="004" kicker="Products" aside="Availability from the feature registry"
      title={<>Nine products.<br />One edge each.</>}
      lede={<p>Post-quantum vault authorization. Privacy with a post-quantum spend key. Screening before you sign. Economics you can check. Each product shows its edge, how it works, its limits and its real state, read from the feature registry.</p>}>
      {wide ? (
        <div ref={ref} className={`showroom ${scrolly ? 'is-scrolly' : ''}`} style={scrolly ? { height: `${PRODUCTS.length * 62 + 40}vh` } : undefined}>
          <div className="sr-pin page">
            <nav className="sr-index" aria-label="Products">
              <ol>
                {PRODUCTS.map((q, i) => (
                  <li key={q.id}>
                    <button type="button" aria-current={i === sel ? 'true' : undefined} onClick={() => pick(i)}>
                      <span className="micro">{q.no}</span><span className="sr-iname">{q.name}</span><Avail id={q.featureIds[0]!} />
                    </button>
                  </li>
                ))}
              </ol>
              {scrolly ? <p className="micro muted sr-hint">Scroll, or pick a product</p> : null}
            </nav>
            <Stage p={p} />
          </div>
        </div>
      ) : (
        <div className="showroom-stack page">
          {PRODUCTS.map((q) => <Stage key={q.id} p={q} />)}
        </div>
      )}
    </Chapter>
  );
}
