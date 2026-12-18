import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MotionProvider, Wordmark, useMotionSettings } from '@omega/design';
import { cachedHtml, loadHtml, manifest, pageFor, SECTION_LABEL, type PageMeta, type Status } from './data.ts';
import { navigate, useLocation } from './router.ts';
import { Search } from './components/Search.tsx';
import { StatusStamp, STATUS_MEANING } from './components/StatusStamp.tsx';

const fmtDate = (iso: string) => iso.slice(0, 10);
const fmtTime = (iso: string) => iso.slice(11, 16) + ' UTC';

// ------------------------------------------------------------------ theme
type Theme = 'paper' | 'graphite';
function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.getAttribute('data-theme') === 'graphite' ? 'graphite' : 'paper'));
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'graphite' ? '#121313' : '#F1EEE6');
    try { localStorage.setItem('omega-docs-theme', theme); } catch { /* storage blocked */ }
  }, [theme]);
  return [theme, setTheme];
}

function Settings() {
  const [theme, setTheme] = useTheme();
  const { appMotion, setAppMotion, system } = useMotionSettings();
  return (
    <div className="settings">
      <div className="seg" role="group" aria-label="Theme">
        {(['paper', 'graphite'] as const).map((t) => (
          <button key={t} type="button" className="seg__btn" aria-pressed={theme === t} onClick={() => setTheme(t)}>{t === 'paper' ? 'Paper' : 'Graphite'}</button>
        ))}
      </div>
      <button
        type="button"
        role="switch"
        className="seg__btn seg__btn--solo"
        aria-checked={appMotion && !system}
        disabled={system}
        title={system ? 'Reduced motion is set by your system' : undefined}
        onClick={() => setAppMotion(!appMotion)}
      >
        Motion {system ? 'off (system)' : appMotion ? 'on' : 'off'}
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ nav
function Nav({ path, onNavigate }: { path: string; onNavigate?: () => void }) {
  return (
    <nav className="nav" aria-label="Documentation">
      {manifest.nav.map((s) => (
        <section key={s.id} className="nav__sec" aria-labelledby={`nav-${s.id}`}>
          <h2 id={`nav-${s.id}`} className="nav__title">{s.title}</h2>
          {s.groups.map((g) => (
            <div key={g.title ?? '_'} className="nav__group">
              {g.title ? <h3 className="nav__group-title">{g.title}</h3> : null}
              <ul>
                {g.routes.map((r) => {
                  const p = manifest.pages[r]!;
                  const here = r === path;
                  return (
                    <li key={r}>
                      <a href={r} className={`nav__link${here ? ' is-here' : ''}`} aria-current={here ? 'page' : undefined} onClick={onNavigate}>
                        <span className="nav__text">{p.title}</span>
                        {p.status ? <span className={`nav__mark nav__mark--${markOf(p.status)}`} title={p.status} aria-hidden="true" /> : null}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </nav>
  );
}
const markOf = (s: Status) => (s === 'Live' ? 'live' : s === 'Launching soon' ? 'launching' : 'coming');

// ------------------------------------------------------------------ page
function useArticleBehaviour(ref: React.RefObject<HTMLElement | null>, html: string | undefined) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onClick = async (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-copy]');
      if (!btn) return;
      const code = btn.closest('.doc-codeblock')?.querySelector('code')?.textContent ?? '';
      try { await navigator.clipboard.writeText(code); btn.textContent = 'Copied'; } catch { btn.textContent = 'Copy failed'; }
      setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, [ref, html]);
}

function Toc({ page }: { page: PageMeta }) {
  const hs = page.headings.filter((h) => h.depth === 2 || h.depth === 3);
  if (hs.length < 3) return null;
  return (
    <nav className="toc" aria-label="On this page">
      <p className="toc__title om-micro">On this page</p>
      <ul>
        {hs.map((h) => (
          <li key={h.id} className={`toc__item toc__item--${h.depth}`}><a href={`#${h.id}`}>{h.text}</a></li>
        ))}
      </ul>
    </nav>
  );
}

function SourceHint({ page }: { page: PageMeta }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="srchint">
      <span className="om-micro">Edit locally</span>
      <code className="srchint__path">{page.source}</code>
      <button type="button" className="linkbtn" onClick={async () => { try { await navigator.clipboard.writeText(page.source); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* ignore */ } }}>
        {copied ? 'Copied' : 'Copy path'}
      </button>
      <a className="linkbtn" href={page.raw}>View source</a>
    </div>
  );
}

function PageView({ page, hash }: { page: PageMeta; hash: string }) {
  const [html, setHtml] = useState<string | undefined>(() => cachedHtml(page.key));
  const [err, setErr] = useState(false);
  const art = useRef<HTMLElement>(null);
  const h1 = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let live = true;
    setErr(false);
    const c = cachedHtml(page.key);
    setHtml(c);
    if (c === undefined) loadHtml(page.key).then((h) => live && setHtml(h), () => live && setErr(true));
    return () => { live = false; };
  }, [page.key]);
  useArticleBehaviour(art, html);

  const prev = page.prev ? pageFor(page.prev) : undefined;
  const next = page.next ? pageFor(page.next) : undefined;
  const isLegal = page.section === 'legal';
  const isRef = page.kind === 'repo' || page.kind === 'openapi';

  return (
    <article className={`page${isLegal ? ' page--legal' : ''}`} ref={art} data-page={page.route} aria-busy={html === undefined}>
      <header className="page__head">
        <p className="crumbs om-micro">
          <span>{SECTION_LABEL[page.section]}</span>
          {page.group ? <><span aria-hidden="true"> / </span><span>{page.group}</span></> : null}
        </p>
        <h1 className="page__title" tabIndex={-1} ref={h1} id="page-title">{page.title}</h1>
        {page.summary ? <p className="page__summary">{page.summary}</p> : null}
        <dl className="page__meta">
          <div className="page__meta-row">
            <dt className="om-micro">{isRef ? 'Covers' : 'State'}</dt>
            <dd>{page.status ? <StatusStamp status={page.status} /> : <span className="om-stamp om-stamp--md docs-stamp docs-stamp--repo">Repository document</span>}</dd>
          </div>
          <div className="page__meta-row">
            <dt className="om-micro">Last updated</dt>
            <dd className="om-data" title="File modification time of the source at build">{fmtDate(page.updated)} <span className="muted">{fmtTime(page.updated)} · file mtime</span></dd>
          </div>
        </dl>
        {page.status ? <p className="page__statusnote">{STATUS_MEANING[page.status]}</p> : null}
        {isRef ? <p className="page__statusnote">Imported read-only from the repository at build time. The source file is authoritative.</p> : null}
      </header>
      {err ? <p className="doc-note" role="alert">This page could not be loaded. Reload to try again.</p> : null}
      {html === undefined && !err ? <div className="page__loading" aria-hidden="true"><span /><span /><span /></div> : null}
      {html !== undefined ? <div className="doc" dangerouslySetInnerHTML={{ __html: html }} /> : null}
      <footer className="page__foot">
        <SourceHint page={page} />
        <nav className="prevnext" aria-label="Previous and next page">
          {prev ? <a className="prevnext__a prevnext__a--prev" href={prev.route} rel="prev"><span className="om-micro">Previous</span><span className="prevnext__t">{prev.title}</span></a> : <span />}
          {next ? <a className="prevnext__a prevnext__a--next" href={next.route} rel="next"><span className="om-micro">Next</span><span className="prevnext__t">{next.title}</span></a> : <span />}
        </nav>
      </footer>
      <ScrollManager route={page.route} hash={hash} ready={html !== undefined} h1={h1} />
    </article>
  );
}

/** After route change: go to the hash target (and focus it) or to the top (and focus the title). */
let firstLoad = true;
function ScrollManager({ route, hash, ready, h1 }: { route: string; hash: string; ready: boolean; h1: React.RefObject<HTMLHeadingElement | null> }) {
  const first = { get current() { return firstLoad; }, set current(v: boolean) { firstLoad = v; } };
  useLayoutEffect(() => {
    if (!ready) return;
    const target = hash ? document.getElementById(hash) : null;
    if (target) {
      target.scrollIntoView();
      if (!first.current) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
    } else {
      window.scrollTo(0, 0);
      if (!first.current) h1.current?.focus({ preventScroll: true });
    }
    first.current = false;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, hash, ready, h1]);
  return null;
}

// ------------------------------------------------------------------ home
function Home() {
  const all = Object.values(manifest.pages);
  const counts = manifest.statuses.map((s) => [s, all.filter((p) => p.status === s).length] as const);
  const refs = all.filter((p) => !p.status).length;
  useEffect(() => { window.scrollTo(0, 0); }, []);
  return (
    <div className="home">
      <header className="hero">
        <p className="hero__kicker om-micro"><span>OMEGA · documentation</span><span>In development · nothing here moves funds</span></p>
        <h1 className="hero__title" tabIndex={-1} id="page-title">The manual,<br />printed as it stands.</h1>
        <p className="hero__lede">How OMEGA works, what exists today and what does not. Every page carries a printed state, so a design is never read as a deployment.</p>
        <p className="hero__hint"><kbd>/</kbd> to search {all.length} pages</p>
      </header>

      <section className="legend" aria-labelledby="legend-h">
        <h2 id="legend-h" className="legend__h om-micro">How to read a state stamp</h2>
        <ul className="legend__list">
          {counts.map(([s, n]) => (
            <li key={s} className="legend__row">
              <StatusStamp status={s} />
              <span className="legend__text">{STATUS_MEANING[s]}</span>
              <span className="legend__n om-data" aria-label={`${n} pages`}>{String(n).padStart(2, '0')}</span>
            </li>
          ))}
          <li className="legend__row">
            <span className="om-stamp om-stamp--md docs-stamp docs-stamp--repo">Repository document</span>
            <span className="legend__text">Imported read-only from the repo: architecture, chain matrix, ADRs, threat models.</span>
            <span className="legend__n om-data" aria-label={`${refs} pages`}>{String(refs).padStart(2, '0')}</span>
          </li>
        </ul>
      </section>

      {manifest.nav.map((s) => (
        <section key={s.id} className="register" aria-labelledby={`reg-${s.id}`}>
          <div className="register__head">
            <h2 id={`reg-${s.id}`} className="register__title">{s.title}</h2>
            <span className="om-data muted">{s.groups.reduce((n, g) => n + g.routes.length, 0)} pages</span>
          </div>
          {s.groups.map((g) => (
            <div key={g.title ?? '_'} className="register__group">
              {g.title ? <h3 className="register__group-title om-micro">{g.title}</h3> : null}
              <ol className="register__list">
                {g.routes.map((r, i) => {
                  const p = manifest.pages[r]!;
                  return (
                    <li key={r} className="register__row">
                      <span className="register__no om-data" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
                      <a href={r} className="register__link">{p.title}</a>
                      <span className="register__sum">{p.summary}</span>
                      <span className="register__stamp">{p.status ? <StatusStamp status={p.status} size="sm" /> : <span className="om-stamp om-stamp--sm docs-stamp docs-stamp--repo">Repo</span>}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

function NotFound({ path }: { path: string }) {
  return (
    <div className="page">
      <header className="page__head">
        <p className="crumbs om-micro">Not found</p>
        <h1 className="page__title" tabIndex={-1} id="page-title">Nothing printed here.</h1>
        <p className="page__summary">There is no page at <code>{path}</code>. Use search (press <kbd>/</kbd>) or the contents.</p>
      </header>
      <p><a href="/">Back to the documentation index</a></p>
    </div>
  );
}

// ------------------------------------------------------------------ shell
function Shell() {
  const { path, hash } = useLocation();
  const page = pageFor(path);
  const [menu, setMenu] = useState(false);

  // In-app navigation for same-origin links (not raw files, not new tabs, not modified clicks).
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement).closest('a');
      if (!a || a.target || a.hasAttribute('download')) return;
      const href = a.getAttribute('href') ?? '';
      if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/raw/')) return;
      e.preventDefault();
      navigate(href);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    const title = page ? `${page.title} · OMEGA docs` : path === '/' ? 'OMEGA documentation' : 'Not found · OMEGA docs';
    document.title = title;
    const desc = page?.summary || 'How OMEGA works, what exists today, and what does not.';
    document.querySelector('meta[name="description"]')?.setAttribute('content', desc);
    setMenu(false);
  }, [path, page]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menu]);

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <div className="top__inner">
          <a href="/" className="top__brand" aria-label="OMEGA documentation home">
            <Wordmark size={24} byline={false} />
            <span className="top__docs">Docs</span>
          </a>
          <Search />
          <button type="button" className="top__menu seg__btn seg__btn--solo" aria-expanded={menu} aria-controls="sidebar" onClick={() => setMenu((m) => !m)}>
            {menu ? 'Close' : 'Contents'}
          </button>
          <div className="top__settings"><Settings /></div>
        </div>
      </header>
      <div className={`layout${path === '/' ? ' layout--home' : ''}`}>
        <aside id="sidebar" className={`sidebar${menu ? ' is-open' : ''}`}>
          <div className="sidebar__settings"><Settings /></div>
          <Nav path={path} onNavigate={() => setMenu(false)} />
        </aside>
        <main id="main" className="main" tabIndex={-1}>
          {path === '/' ? <Home /> : page ? <PageView key={page.route} page={page} hash={hash} /> : <NotFound path={path} />}
        </main>
        {page ? <aside className="rail" aria-label="Page tools"><Toc page={page} /></aside> : null}
      </div>
      <footer className="foot">
        <div className="foot__inner">
          <Wordmark size={20} />
          <p className="muted">Each page carries its status: Live, Launching soon or Coming soon. No page here is legal or financial advice.</p>
          <p className="om-data muted">Built {fmtDate(manifest.generated)} · <a href="/sitemap.xml">sitemap.xml</a> · <a href="/raw/apps/docs/content/index.json">index.json</a></p>
        </div>
      </footer>
    </>
  );
}

export function App() {
  const [motion, setMotion] = useState(() => { try { return localStorage.getItem('omega-docs-motion') !== 'off'; } catch { return true; } });
  return (
    <MotionProvider motion={motion} onMotionChange={(on) => { setMotion(on); try { localStorage.setItem('omega-docs-motion', on ? 'on' : 'off'); } catch { /* ignore */ } }}>
      <Shell />
    </MotionProvider>
  );
}
