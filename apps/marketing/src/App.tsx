import { FeedbackProvider } from '@omega/design';
import { OmegaMark } from '@omega/design/glass';
import { lazy, Suspense, useEffect } from 'react';
import { FEATURES } from './lib/domain.ts';
import { SITE_URL } from './config.ts';
import { RouterProvider, useRouter } from './lib/router.tsx';
import { SiteMotionProvider, useMotion } from './lib/motion.tsx';
import { useRevealFallback } from './lib/reveal.ts';
import { Field } from './components/Field.tsx';
import { Chrome, Footer } from './components/Chrome.tsx';
import { buildRouteMeta, metaFor } from './content/meta.ts';
import { Home } from './routes/Home.tsx';

const Lab = lazy(() => import('./routes/Lab.tsx'));
const ProductPage = lazy(() => import('./routes/Product.tsx'));
const Proof = lazy(() => import('./routes/Proof.tsx'));
const Trust = lazy(() => import('./routes/Trust.tsx'));
const Legal = lazy(() => import('./routes/Legal.tsx'));
const Status = lazy(() => import('./routes/Status.tsx'));
const PrivacyPolicy = lazy(() => import('./routes/PrivacyPolicy.tsx'));
const Terms = lazy(() => import('./routes/Terms.tsx'));
const WalletPage = lazy(() => import('./routes/Extension.tsx'));
const Token = lazy(() => import('./routes/Token.tsx'));
const NotFound = lazy(() => import('./routes/NotFound.tsx'));

const ROUTES = buildRouteMeta(FEATURES);

function setMeta(sel: string, attr: string, value: string) {
  const el = document.head.querySelector<HTMLElement>(sel);
  if (el) el.setAttribute(attr, value);
}

function Head() {
  const { path } = useRouter();
  useEffect(() => {
    const m = metaFor(ROUTES, path);
    const base = SITE_URL.replace(/\/$/, '');
    const url = base + (path === '/' ? '/' : path);
    document.title = m.title;
    setMeta('meta[name="description"]', 'content', m.description);
    setMeta('link[rel="canonical"]', 'href', url);
    setMeta('meta[property="og:title"]', 'content', m.title);
    setMeta('meta[property="og:description"]', 'content', m.description);
    setMeta('meta[property="og:url"]', 'content', url);
    setMeta('meta[property="og:image"]', 'content', base + m.ogImage);
    setMeta('meta[name="twitter:title"]', 'content', m.title);
    setMeta('meta[name="twitter:description"]', 'content', m.description);
    setMeta('meta[name="twitter:image"]', 'content', base + m.ogImage);
  }, [path]);
  return null;
}

function Reveal() {
  const { motion } = useMotion();
  useRevealFallback(motion);
  return null;
}

function Routes() {
  const { path } = useRouter();
  let page;
  if (path === '/') page = <Home />;
  else if (path === '/lab') page = <Lab />;
  else if (path === '/proof') page = <Proof />;
  else if (path === '/trust') page = <Trust />;
  else if (path === '/status') page = <Status />;
  else if (path === '/privacy-policy') page = <PrivacyPolicy />;
  else if (path === '/terms') page = <Terms />;
  // /extension is kept so old links land on the web wallet page (the download is withdrawn).
  else if (path === '/extension') page = <WalletPage />;
  else if (path === '/token') page = <Token />;
  else if (path.startsWith('/products/')) page = <ProductPage id={path.slice('/products/'.length)} />;
  else if (path.startsWith('/legal/')) page = <Legal slug={path.slice('/legal/'.length)} />;
  else page = <NotFound />;
  return (
    <main id="main" tabIndex={-1}>
      <Suspense fallback={<div className="route-loading page page-top" aria-busy="true"><OmegaMark size={56} breathe /><p className="micro muted">Loading…</p></div>}>
        <div className="route-view" key={path}>{page}</div>
      </Suspense>
    </main>
  );
}

export function App() {
  return (
    <RouterProvider>
      <SiteMotionProvider>
        <FeedbackProvider>
        <Field />
        <a className="skip-link" href="#main">Skip to content</a>
        <Head />
        <Reveal />
        <Chrome />
        <Routes />
        <Footer />
        </FeedbackProvider>
      </SiteMotionProvider>
    </RouterProvider>
  );
}
