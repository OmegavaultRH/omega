/**
 * Omega Glass app shell: a frosted sidebar on desktop, a floating tab bar on phones, a live chain ticker, sheets for
 * everything secondary, and a block-assembly transition between pages. Routing, focus and job tracking are unchanged:
 * the page <h1> still takes focus after navigation and the route title is announced.
 */
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CommandPalette, Dialog, Sheet, useAnnounce, useFeedback, playFinalityTick, type Command } from '@omega/design';
import { ROUTES } from './routes.ts';
import { isTeamOnlyPath, teamAccess } from './adminAccess.ts';
import { matchPath, navigate, useLocation } from '../lib/router.ts';
import { useSettings, useView, useMediaQuery } from './hooks.ts';
import { Link, cx } from './ui.tsx';
import { updateSettings } from '../state/settings.ts';
import { jobs } from '../jobs/jobStore.ts';
import { startTracker } from '../jobs/tracker.ts';
import { queryCache } from '../data/queryCache.ts';
import NotFound from '../pages/NotFound.tsx';
import { GlassBackdrop, OmegaMark } from '@omega/design/glass';
import { Brand } from '../glass/Brand.tsx';
import { Icon } from '../glass/icons.tsx';
import { startChainPulse } from '../glass/chainPulse.ts';
import { crumbFor, isActive, TABS } from '../glass/nav.ts';
import { installPullToRefresh, installSheetDrag, installTabSwipe } from '../glass/mobileGestures.ts';
import { OmegaWalletHost } from '../components/OmegaWallet.tsx';
import { BridgeWatch } from '../components/BridgeWatch.tsx';
import { TRANSPARENCY_PAGE_OPEN } from './pageFlags.ts';
import { ActivityTape, EnvChip, MoreSheet, SideNav, TabBar, ThemeButton, WalletCard, WalletPill, usePendingCount } from '../glass/ShellParts.tsx';

function resolve(pathname: string) {
  for (const r of ROUTES) {
    const p = matchPath(r.path, pathname);
    if (p) return { route: r, params: p };
  }
  return null;
}

/** /admin/* without a connected team wallet: nothing of the page is rendered. */
function TeamOnly({ connected }: { connected: boolean }) {
  return (
    <div className="w-page" data-testid="team-only">
      <h1 tabIndex={-1}>Team only</h1>
      <p className="w-fresh">{connected ? 'This page is only for Omega team wallets. The connected wallet is not one of them.' : 'This page is only for Omega team wallets. Connect a team wallet to open it.'}</p>
      <p>
        <Link to="/">Back to Home</Link>
      </p>
    </div>
  );
}

/** Page loading: the Ω builds itself block by block. */
function Assembling() {
  return (
    <div className="g-loading" role="status">
      <OmegaMark size={64} breathe />
      <span className="g-loading__t">Loading…</span>
    </div>
  );
}

/** A row of blocks that fills once per navigation: the shell's "assembling" cue (decorative). */
function AssemblyBar({ k }: { k: string }) {
  return (
    <span className="g-assembly" key={k} aria-hidden="true">
      {Array.from({ length: 12 }, (_, i) => (
        <i key={i} style={{ ['--i' as string]: i }} />
      ))}
    </span>
  );
}

export function Shell() {
  const loc = useLocation();
  const announce = useAnnounce();
  const { toast } = useFeedback();
  const s = useSettings();
  const v = useView();
  const [palette, setPalette] = useState(false);
  const [more, setMore] = useState(false);
  const [walletSheet, setWalletSheet] = useState(false);
  const [activity, setActivity] = useState(false);
  const mobile = useMediaQuery('(max-width: 900px)');
  const pending = usePendingCount();
  const hit = resolve(loc.pathname);
  const mainRef = useRef<HTMLElement>(null);
  const pullRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  // Which way the page slides in on the phone: tabs to the right come in from the right, deeper pages push in.
  const tabIndex = (p: string) => TABS.findIndex((t) => isActive(t, p));
  const prevPath = useRef(loc.pathname);
  const slide = useMemo(() => {
    const a = tabIndex(prevPath.current);
    const b = tabIndex(loc.pathname);
    prevPath.current = loc.pathname;
    if (a >= 0 && b >= 0 && a !== b) return b > a ? 'from-right' : 'from-left';
    return b < 0 ? 'push' : 'fade';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname]);
  const team = teamAccess(v);
  const locked = isTeamOnlyPath(loc.pathname) && !team;
  const crumb = crumbFor(loc.pathname);

  useEffect(() => {
    announce(`${hit?.route.title ?? 'Not found'} page`);
    setActivity(false);
    setWalletSheet(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname]);

  useEffect(() => startChainPulse(v.chainId), [v.chainId]);

  // Phone gestures: drag sheets down, swipe between tabs, pull to refresh.
  useEffect(() => {
    if (!mobile || !mainRef.current || !pullRef.current) return;
    const offs = [
      installSheetDrag(),
      installTabSwipe(mainRef.current, (dir) => {
        const i = TABS.findIndex((t) => isActive(t, window.location.pathname));
        const next = TABS[i + dir];
        if (i >= 0 && next) navigate(next.to);
      }),
      installPullToRefresh(mainRef.current, pullRef.current, () => queryCache.poke('')),
    ];
    return () => offs.forEach((f) => f());
  }, [mobile]);

  // Large title scrolls away → its name moves into the bar (iOS style).
  useEffect(() => {
    if (!mobile) return;
    setScrolled(false);
    const h1 = document.querySelector('.g-view h1');
    if (!h1 || typeof IntersectionObserver !== 'function') return;
    const io = new IntersectionObserver(([e]) => setScrolled(!e!.isIntersecting), { rootMargin: '-64px 0px 0px 0px' });
    io.observe(h1);
    return () => io.disconnect();
  }, [mobile, loc.pathname]);

  useEffect(
    () =>
      startTracker(jobs(), (r) => {
        // "Confirmed" the moment the receipt says success (Robinhood Chain: about a second). The same toast key as
        // "Sent — waiting to confirm" (TxFlow), so the slip changes in place instead of piling up.
        for (const id of r.included) {
          const j = jobs().get(id);
          if (!j) continue;
          toast({ key: `tx:${id}`, title: j.meta.title, body: 'Done. Your balances are updated.', stamp: 'final' });
        }
        for (const id of r.reverted) {
          const j = jobs().get(id);
          if (j) toast({ key: `tx:${id}`, title: j.meta.title, body: 'It didn’t go through. Nothing was swapped or sent; only the network fee was used.', stamp: 'unknown', timeout: 0 });
        }
        if (r.included.length || r.reverted.length) queryCache.poke('wallet:');
        if (r.included.length) playFinalityTick({ confirmedFinal: true, enabled: s.sound === 'on' });
        if (r.finalized.length) announce(`${r.finalized.length} transaction${r.finalized.length > 1 ? 's' : ''} settled on Ethereum.`);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const commands: Command[] = useMemo(
    () => [
      ...ROUTES.filter((r) => r.nav).map((r) => ({ id: `go${r.path}`, label: `Go to ${r.title}`, group: 'Navigate', hint: r.hint, ...(r.key ? { shortcut: r.key } : {}), run: () => navigate(r.path) })),
      { id: 'theme-light', label: 'Use light theme', group: 'Look', run: () => updateSettings({ theme: 'paper' }) },
      { id: 'theme-dark', label: 'Use dark theme', group: 'Look', run: () => updateSettings({ theme: 'graphite' }) },
      { id: 'theme-auto', label: 'Theme follows my device', group: 'Look', run: () => updateSettings({ theme: 'system' }) },
      { id: 'activity', label: 'Show recent activity', group: 'Navigate', run: () => setActivity(true) },
      { id: 'fees', label: 'Open fee table', group: 'Admin', hint: 'Signers only', run: () => navigate('/fees') },
      ...(team ? [{ id: 'deploy', label: 'Open contract deployment', group: 'Admin', hint: 'Team wallets only', run: () => navigate('/admin/deploy') }] : []),
      { id: 'states', label: 'Show every edge state', group: 'Help', hint: 'How screens look when empty, loading or broken', run: () => navigate('/states') },
      ...(TRANSPARENCY_PAGE_OPEN ? [{ id: 'demo', label: s.demoDataset ? 'Hide transparency demo dataset' : 'Show transparency demo dataset', group: 'Look', hint: 'Made-up numbers, always marked DEMO', run: () => updateSettings({ demoDataset: !s.demoDataset }) }] : []),
    ],
    [s.motion, s.demoDataset, team],
  );

  const Page = hit?.route.component;
  return (
    <div className={cx('g-app', mobile ? 'is-mobile' : 'is-desktop')}>
      <GlassBackdrop />
      <a className="w-skip" href="#main">
        Skip to content
      </a>
      {!mobile ? (
        <aside className="g-side" aria-label="Sidebar">
          <div className="g-side__top">
            <Link to="/" className="g-side__brand" aria-label="OMEGA home">
              <Brand />
            </Link>
          </div>
          <button type="button" className="g-search" onClick={() => setPalette(true)} aria-keyshortcuts="Meta+K Control+K">
            <Icon name="search" size={16} />
            <span>Search</span>
          </button>
          <SideNav current={loc.pathname} pending={pending} />
          <WalletCard />
        </aside>
      ) : null}
      <div className="g-col">
        <header className={cx('g-top', mobile && scrolled && 'is-scrolled')} aria-label="App bar">
          {mobile ? (
            <>
              <Link to="/" className="g-top__brand" aria-label="OMEGA home">
                <Brand />
              </Link>
              <p className={cx('g-top__title', scrolled && 'is-on')} aria-hidden="true">
                {hit?.route.title ?? ''}
              </p>
            </>
          ) : (
            <p className="g-crumb">
              {crumb?.group ? <span className="g-crumb__g">{crumb.group}</span> : null}
              <span className="g-crumb__l">{crumb?.label ?? hit?.route.title ?? 'Not found'}</span>
            </p>
          )}
          <AssemblyBar k={loc.pathname} />
          <div className="g-top__end">
            <button type="button" className={cx('g-iconbtn', pending > 0 && 'has-pending')} onClick={() => setActivity(true)} aria-label={pending ? `Notifications, ${pending} waiting` : 'Notifications'} aria-haspopup="dialog">
              <Icon name="bell" size={18} />
              {pending ? <span className="g-iconbtn__badge">{pending}</span> : null}
            </button>
            {mobile ? (
              <WalletPill onOpen={() => setWalletSheet(true)} />
            ) : (
              <ThemeButton />
            )}
          </div>
        </header>
        <main className="g-main" id="main" tabIndex={-1} ref={mainRef}>
          {mobile ? (
            <div className="g-ptr" ref={pullRef} aria-hidden="true">
              <OmegaMark size={22} />
            </div>
          ) : null}
          <div className={cx('g-view', mobile && `g-view--${slide}`)} key={loc.pathname}>
            <Suspense fallback={<Assembling />}>{locked ? <TeamOnly connected={v.connected} /> : Page ? <Page params={hit.params} /> : <NotFound />}</Suspense>
          </div>
        </main>
      </div>
      {mobile ? (
        <>
          <TabBar current={loc.pathname} onMore={() => setMore(true)} moreOpen={more} pending={pending} />
          <MoreSheet team={team} open={more} onClose={() => setMore(false)} current={loc.pathname} />
          <Sheet open={walletSheet} onClose={() => setWalletSheet(false)} title="Wallet" lazy className="g-walletsheet">
            <WalletCard />
            <div className="g-walletsheet__env">
              <EnvChip />
            </div>
          </Sheet>
        </>
      ) : null}
      <Dialog open={activity} onClose={() => setActivity(false)} title="Notifications" lazy className="g-drawer" kicker={pending ? `${pending} waiting` : undefined}>
        <ActivityTape />
        <Link to="/activity" className="om-btn om-btn--outline g-drawer__more" onClick={() => setActivity(false)}>
          All activity
        </Link>
      </Dialog>
      <BridgeWatch />
      <CommandPalette commands={commands} open={palette} onOpenChange={setPalette} />
      <OmegaWalletHost />
    </div>
  );
}

export function Frame({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
