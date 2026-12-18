import { productById, PRODUCTS } from '../content/products.ts';
import { FeatureRows } from '../components/Availability.tsx';
import { ProductFigure } from '../components/ProductFigure.tsx';
import { Link } from '../lib/router.tsx';
import NotFound from './NotFound.tsx';

const RELATED: Record<string, { to: string; label: string }[]> = {
  vaults: [{ to: '/#mechanics', label: 'Room 01 · Authorization' }, { to: '/lab#deposit', label: 'Lab · Mock deposit' }, { to: '/lab#recovery', label: 'Lab · Mock recovery' }],
  'wallet-security': [{ to: '/lab#approval', label: 'Lab · Transaction approval' }],
  'privacy-pools': [{ to: '/lab#shielded', label: 'Lab · Shielded transfer' }, { to: '/lab#compare', label: 'Lab · Find the link' }],
  'quantum-privacy-pools': [{ to: '/#mechanics', label: 'Room 03 · Note ownership' }],
  rewards: [{ to: '/proof', label: 'Proof Machine' }, { to: '/#mechanics', label: 'Room 04 · Fee routing' }],
};

export default function Product({ id }: { id: string }) {
  const p = productById(id);
  if (!p) return <NotFound />;
  const i = PRODUCTS.indexOf(p);
  const prev = PRODUCTS[(i - 1 + PRODUCTS.length) % PRODUCTS.length]!, next = PRODUCTS[(i + 1) % PRODUCTS.length]!;
  return (
    <article className="product page page-top" aria-labelledby="p-h">
      <div className="kicker"><span className="micro">Product {p.no} / 09</span><Link className="micro textlink" to="/#showroom">All products</Link></div>
      <header className="product-head">
        <div>
          <h1 id="p-h" className="display product-name">{p.name}</h1>
          {p.qualifier ? <p className="sr-qual micro">{p.qualifier}</p> : null}
          <p className="lede">{p.line}</p>
        </div>
        <div className="product-figure"><ProductFigure kind={p.figure} /></div>
      </header>
      <section className="product-avail" aria-labelledby="av-h">
        <h2 id="av-h" className="micro">Availability · from the feature registry</h2>
        <FeatureRows ids={p.featureIds} />
      </section>
      <div className="product-body">
        <section><h2 className="title">Why it matters</h2><p>{p.useCase}</p></section>
        <section><h2 className="title">How it works</h2><ol className="num-list">{p.mechanism.map((m) => <li key={m}>{m}</li>)}</ol></section>
        <section><h2 className="title">Constraints</h2><ul className="con-list">{p.constraints.map((m) => <li key={m}>{m}</li>)}</ul></section>
      </div>
      {RELATED[p.id] && (
        <nav className="product-related" aria-label="Try it">
          <span className="micro">Try it</span>
          {RELATED[p.id]!.map((r) => <Link key={r.to + r.label} className="chip" to={r.to}>{r.label} →</Link>)}
        </nav>
      )}
      <nav className="product-pager" aria-label="Other products">
        <Link to={`/products/${prev.id}`}><span className="micro">← {prev.no}</span> <span className="title">{prev.name}</span></Link>
        <Link to={`/products/${next.id}`}><span className="micro">{next.no} →</span> <span className="title">{next.name}</span></Link>
      </nav>
    </article>
  );
}
