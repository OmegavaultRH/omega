import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { CommandPalette, FeedbackProvider, MotionProvider, type Command } from '@omega/design';
import { AppStateProvider, useApp } from './lib/state.tsx';
import { extUrl, send } from './lib/client.ts';
import type { Surface } from './lib/types.ts';
import { NavCtx, useNav as useNavLocal, type Nav, type Route, type RouteName } from './parts.tsx';
import { Icon } from './kit.tsx';
import { OmegaLogo } from './logo.tsx';
import { GlassBackdrop } from '@omega/design/glass';
import { Home } from './screens/Home.tsx';
import { Onboarding } from './screens/Onboarding.tsx';
import { openSideView, SIDE_VIEW_LABEL } from './lib/compat.ts';
import { blockedOnChain } from './lib/networks.ts';
import { NotOnNetwork } from './NotOnNetwork.tsx';
import { lockNotes, notesIdleLock } from './privacy/notesLock.ts';

// Home and onboarding load with the popup; every other screen is a separate chunk fetched on first visit (and
// prefetched when the browser is idle) so the popup's cold start only parses what the first screen needs.
const places = () => import('./screens/Places.tsx');
const flows = () => import('./screens/Flows.tsx');
const security = () => import('./screens/Security.tsx');
const settings = () => import('./screens/Settings.tsx');
const vault = () => import('./screens/Vault.tsx');
const vaultHome = () => import('./screens/VaultHome.tsx');
const hubs = () => import('./screens/Hubs.tsx');
const wallet = () => import('./screens/Wallet.tsx');
const wconnect = () => import('./screens/WalletConnect.tsx');
const L = <M, K extends keyof M>(load: () => Promise<M>, key: K) => lazy(() => load().then((m) => ({ default: m[key] as ComponentType<any> })));
const Activity = L(places, 'Activity');
const ActivityPane = L(places, 'ActivityPane');
const Missions = L(places, 'Missions');
const Privacy = L(places, 'Privacy');
const Proof = L(places, 'Proof');
const Protect = L(places, 'Protect');
const Bridge = L(flows, 'Bridge');
const JobReview = L(flows, 'JobReview');
const Swap = L(flows, 'Swap');
const Security = L(security, 'Security');
const SiteReview = L(security, 'SiteReview');
const Sites = L(security, 'Sites');
const Diagnostics = L(settings, 'Diagnostics');
const Settings = L(settings, 'Settings');
const Watch = L(settings, 'Watch');
const Pair = L(vault, 'Pair');
const Recovery = L(vault, 'Recovery');
const VaultSetup = L(vault, 'VaultSetup');
const VaultHome = L(vaultHome, 'VaultHome');
const Pay = L(hubs, 'Pay');
const More = L(hubs, 'More');
const WalletHome = L(wallet, 'WalletHome');
const WalletNew = L(wallet, 'WalletNew');
const WalletImport = L(wallet, 'WalletImport');
const WalletBackup = L(wallet, 'WalletBackup');
const Approve = L(wallet, 'Approve');
const WalletConnect = L(wconnect, 'WalletConnect');
export function prefetchScreens() {
  void flows(); void hubs(); void places(); void settings(); void security(); void wallet(); void wconnect();
}

/** Bottom tabs: the five places a thumb goes most. Everything else lives one tap deeper (More). */
export const TABS = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'swap', label: 'Swap', icon: 'swap' },
  { id: 'pay', label: 'Pay', icon: 'pay' },
  { id: 'privacy', label: 'Privacy', icon: 'privacy' },
  { id: 'more', label: 'More', icon: 'more' },
] as const;
type TabId = (typeof TABS)[number]['id'];
const TAB_IDS = new Set<string>(TABS.map((t) => t.id));
const tabIndex = (id: string) => TABS.findIndex((t) => t.id === id);
/**
 * The tab each screen lives under (what the tab bar highlights when the screen is opened from search or a shortcut).
 * Send and receive are segments of Pay; everything not listed lives under More.
 */
const OWNER: Partial<Record<RouteName, TabId>> = { home: 'home', swap: 'swap', pay: 'pay', send: 'pay', receive: 'pay', privacy: 'privacy', job: 'home', review: 'home', approve: 'home' };
export function tabOf(r: RouteName): TabId {
  return OWNER[r] ?? 'more';
}

/** Screens that open as a full browser tab from the popup (a permission prompt, a file download, or a site request). */
const FULL_FROM_POPUP: ReadonlySet<RouteName> = new Set(['recovery', 'sites', 'review', 'approve', 'pair', 'diagnostics']);
const FULL_FROM_PANEL: ReadonlySet<RouteName> = new Set(['review', 'approve']);

type Dir = 'push' | 'pop' | 'left' | 'right' | 'none';

function parseHash(): Route | null {
  const m = /^#\/([A-Za-z]+)(?:\/([A-Za-z0-9_-]+))?/.exec(location.hash);
  if (!m) return null;
  return { name: m[1] as RouteName, ...(m[2] ? { param: m[2] } : {}) };
}

/** send/receive are segments of the Pay tab. */
function normalize(r: Route): Route {
  if (r.name === 'send' || r.name === 'receive') return { name: 'pay', param: r.name };
  return r;
}

const THEME_KEY = 'omega.theme';
/** Applied synchronously in mount.tsx from localStorage, then kept in sync with settings here (no flash). */
export function applyTheme(t: string | undefined) {
  const theme = t ?? 'paper';
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* storage disabled */
  }
}
export function cachedTheme(): string {
  try {
    return localStorage.getItem(THEME_KEY) ?? 'paper';
  } catch {
    return 'paper';
  }
}
export function effectiveDark(): boolean {
  const t = document.documentElement.getAttribute('data-theme');
  if (t) return t === 'graphite';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

function useTheme() {
  const { snap } = useApp();
  useEffect(() => {
    if (snap) applyTheme(snap.settings.theme);
  }, [snap?.settings.theme]);
}

export async function lockAll() {
  lockNotes();
  await Promise.allSettled([send('vault.lock'), send('wallet.lock' as never)]);
}

function Shell({ surface }: { surface: Surface }) {
  const { snap, error } = useApp();
  useTheme();
  const initial = (surface === 'dashboard' && parseHash()) || { name: 'home' as const };
  const [stack, setStack] = useState<Route[]>([normalize(initial)]);
  const [dir, setDir] = useState<Dir>('none');
  const [palette, setPalette] = useState(false);
  const route = stack[stack.length - 1]!;
  const mainRef = useRef<HTMLElement>(null);

  const full = useCallback((r: RouteName | Route) => {
    const rr = typeof r === 'string' ? { name: r } : r;
    const url = extUrl(`dashboard.html#/${rr.name}${rr.param ? `/${rr.param}` : ''}`);
    if (surface === 'dashboard') {
      setStack((s) => [...s, rr]);
      history.replaceState(null, '', `#/${rr.name}${rr.param ? `/${rr.param}` : ''}`);
    } else void chrome.tabs.create({ url });
  }, [surface]);

  const stackRef = useRef(stack);
  stackRef.current = stack;
  const go = useCallback((r: RouteName | Route) => {
    const rr = normalize(typeof r === 'string' ? { name: r } : r);
    if (surface === 'popup' && FULL_FROM_POPUP.has(rr.name)) return full(rr);
    if (surface === 'sidepanel' && FULL_FROM_PANEL.has(rr.name)) return full(rr);
    const s = stackRef.current;
    const cur = s[s.length - 1]!;
    if (TAB_IDS.has(rr.name)) {
      const a = tabIndex(s[0]!.name);
      const b = tabIndex(rr.name);
      setDir(s.length > 1 && a === b ? 'pop' : b > a ? 'right' : b < a ? 'left' : 'none');
      setStack([rr]);
    } else if (!(cur.name === rr.name && cur.param === rr.param)) {
      setDir('push');
      setStack([...s.filter((x) => x.name !== rr.name), rr]);
    }
    if (surface === 'dashboard') history.replaceState(null, '', `#/${rr.name}${rr.param ? `/${rr.param}` : ''}`);
  }, [surface, full]);
  const back = useCallback(() => {
    setDir('pop');
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }, []);

  /**
   * Search, shortcuts and deep links jump straight to a screen: rebuild the stack under the tab that owns it, so the
   * tab bar highlights the right tab and Back returns to that tab's root (not to wherever the jump started).
   */
  const jump = useCallback((r: RouteName | Route) => {
    const rr = normalize(typeof r === 'string' ? { name: r } : r);
    if (TAB_IDS.has(rr.name) || (surface === 'popup' && FULL_FROM_POPUP.has(rr.name)) || (surface === 'sidepanel' && FULL_FROM_PANEL.has(rr.name)) || surface === 'dashboard') return go(rr);
    const owner = tabOf(rr.name);
    const s = stackRef.current;
    const cur = s[s.length - 1]!;
    if (cur.name === rr.name && cur.param === rr.param) return;
    const a = tabIndex(s[0]!.name);
    const b = tabIndex(owner);
    setDir(a === b ? 'push' : b > a ? 'right' : 'left');
    setStack([{ name: owner }, rr]);
  }, [surface, go]);


  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true });
    mainRef.current?.scrollTo?.({ top: 0 });
  }, [route.name, route.param]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape' && stack.length > 1) {
        e.preventDefault();
        back();
        return;
      }
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const k = e.key.toLowerCase();
      const to = k === 'w' ? 'swap' : k === 's' ? 'send' : k === 'r' ? 'receive' : k === 'x' ? 'security' : k === 'h' ? 'home' : null;
      if (to && snap?.profile.onboarded) {
        e.preventDefault();
        jump(to as RouteName);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [back, jump, stack.length, snap?.profile.onboarded]);

  useEffect(() => {
    if (surface !== 'dashboard') return;
    const on = () => {
      const r = parseHash();
      if (r) setStack((s) => [...s, normalize(r)]);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [surface]);

  // Touch the sessions on interaction so idle-lock measures real inactivity.
  const anyUnlocked = snap?.lock === 'unlocked' || (snap?.wallet ? !snap.wallet.locked : false);
  useEffect(() => {
    if (!anyUnlocked) return;
    let last = 0;
    const t = () => {
      if (Date.now() - last > 20_000) {
        last = Date.now();
        void send('vault.touch').catch(() => undefined);
        void send('wallet.touch' as never).catch(() => undefined);
      }
    };
    document.addEventListener('pointerdown', t);
    document.addEventListener('keydown', t);
    return () => {
      document.removeEventListener('pointerdown', t);
      document.removeEventListener('keydown', t);
    };
  }, [anyUnlocked]);

  // Privacy notes lock with the wallet (auto-lock, Lock now from another page) and after the same idle time.
  const wasUnlocked = useRef(anyUnlocked);
  useEffect(() => {
    if (wasUnlocked.current && !anyUnlocked) lockNotes();
    wasUnlocked.current = anyUnlocked;
  }, [anyUnlocked]);
  const idleMinutes = snap?.settings.idleLockMinutes ?? 5;
  useEffect(() => {
    const idle = notesIdleLock(idleMinutes * 60_000);
    const t = () => idle.touch();
    document.addEventListener('pointerdown', t);
    document.addEventListener('keydown', t);
    const iv = setInterval(() => idle.check(), 15_000);
    return () => {
      clearInterval(iv);
      document.removeEventListener('pointerdown', t);
      document.removeEventListener('keydown', t);
    };
  }, [idleMinutes]);

  const nav: Nav = useMemo(() => ({ route, go, back, full, surface, canBack: stack.length > 1 && !(surface === 'dashboard' && stack.length > 1 && TAB_IDS.has(route.name)) }), [route, go, back, full, surface, stack.length]);

  const commands: Command[] = useMemo(() => {
    const c = (id: RouteName, label: string, group: string, shortcut?: string, hint?: string): Command => ({ id, label, group, ...(shortcut ? { shortcut } : {}), ...(hint ? { hint } : {}), run: () => jump(id) });
    return [
      c('home', 'Home', 'Go to', 'H'),
      c('send', 'Send', 'Money', 'S', 'Send to an address, a private address or a receive code.'),
      c('receive', 'Receive', 'Money', 'R'),
      c('swap', 'Swap', 'Money', 'W', 'Live prices. You check everything before signing.'),
      c('bridge', 'Bridge', 'Money'),
      c('privacy', 'Privacy', 'Money'),
      c('proof', 'HoodLock, $OMEGA and rewards', 'Money'),
      c('activity', 'Activity', 'Go to'),
      c('security', 'Security', 'Safety', 'X'),
      c('wallet', 'Wallet and accounts', 'Account'),
      c('walletconnect', 'WalletConnect', 'Account', undefined, 'Connect an app on another device with a link or QR code.'),
      c('protect', 'Omega Vault', 'Account'),
      c('vault', 'Device key', 'Account'),
      c('recovery', 'Backup (recovery kit)', 'Account'),
      c('sites', 'Websites you allowed', 'Account'),
      c('watch', 'Watch an address', 'Account'),
      c('settings', 'Settings', 'Go to'),
      c('missions', 'Missions', 'Learn'),
      c('diagnostics', 'Diagnostics file for support', 'Help'),
      { id: 'lock', label: 'Lock now', group: 'Account', shortcut: 'L', run: () => void lockAll() },
      { id: 'theme', label: 'Switch light / dark', group: 'View', run: () => void send('settings.update', { theme: effectiveDark() ? 'paper' : 'graphite' }) },
      { id: 'sidepanel', label: SIDE_VIEW_LABEL, group: 'View', run: () => void openSidePanel() },
      { id: 'dashboard', label: 'Open full page', group: 'View', run: () => full(route) },
    ];
  }, [jump, full, route]);

  useEffect(() => {
    if (snap && !(window as { __omegaReady?: boolean }).__omegaReady) {
      (window as { __omegaReady?: boolean }).__omegaReady = true;
      requestAnimationFrame(() => {
        performance.mark('omega:interactive');
        const idle = (window as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 200));
        idle(prefetchScreens);
      });
    }
  }, [snap]);

  if (error && !snap) {
    return (
      <div className="x-app x-fatal" data-surface={surface}>
        <GlassBackdrop />
        <div className="g-card g-card--bad">
          <b className="g-h2">Omega couldn't start</b>
          <p className="g-sub">Close it and open it again. If it keeps happening, restart the browser.</p>
          <p className="x-fine">{error}</p>
        </div>
      </div>
    );
  }
  if (!snap) return <div className="x-app x-boot" data-surface={surface} aria-busy="true"><GlassBackdrop /></div>;
  if (!snap.profile.onboarded) {
    return (
      <MotionProvider motion={snap.settings.motion !== 'reduced'}>
        <NavCtx.Provider value={nav}>
          <div className="x-app" data-surface={surface}>
            <GlassBackdrop />
            <Onboarding compact={surface !== 'dashboard'} />
          </div>
        </NavCtx.Provider>
      </MotionProvider>
    );
  }

  const reduced = snap.settings.motion === 'reduced';
  const loading = <ScreenSkeleton />;
  const viewKey = `${route.name}/${route.param ?? ''}/${stack.length}`;
  const screen = (r: Route) => (
    <div key={viewKey} className={`g-view g-nav-${reduced ? 'none' : dir}`}>
      {blockedOnChain(r.name, snap.profile.chainId) ? <NotOnNetwork route={r.name} chainId={snap.profile.chainId} /> : renderRoute(r)}
    </div>
  );

  if (surface === 'dashboard') {
    const focused = route.name === 'review' || route.name === 'approve';
    if (focused) {
      // A site's request opens in its own small window: only the request, nothing else to click by mistake.
      return (
        <MotionProvider motion={!reduced}>
          <NavCtx.Provider value={{ ...nav, canBack: false }}>
            <div className="x-app" data-surface={surface} data-route={route.name}>
              <GlassBackdrop />
              <main className="x-main" ref={mainRef} tabIndex={-1} style={{ maxWidth: 640, margin: '0 auto', width: '100%' }}>
                <Suspense fallback={loading}>{screen(route)}</Suspense>
              </main>
            </div>
          </NavCtx.Provider>
        </MotionProvider>
      );
    }
    return (
      <MotionProvider motion={!reduced}>
        <NavCtx.Provider value={nav}>
          <div className="x-app x-desk" data-surface={surface} data-route={route.name} data-demo={snap.profile.demo ? 'on' : 'off'}>
            <GlassBackdrop />
            <DashRail />
            <aside className="x-desk__core" aria-label="Overview and balances">
              <Home />
            </aside>
            <main className="x-main x-desk__work" ref={mainRef} tabIndex={-1} aria-live="off">
              <Suspense fallback={loading}>{screen(route.name === 'home' ? { name: 'swap' } : route)}</Suspense>
            </main>
            <aside className="x-desk__tape" aria-label="On the way and history">
              <Suspense fallback={loading}>
                <ActivityPane />
              </Suspense>
            </aside>
            <CommandPalette commands={commands} open={palette} onOpenChange={setPalette} placeholder="Type an action or a place" />
          </div>
        </NavCtx.Provider>
      </MotionProvider>
    );
  }
  // The root of the stack is always a tab (go/jump guarantee it); fall back to the screen's owner just in case.
  const tab = (TAB_IDS.has(stack[0]!.name) ? stack[0]!.name : tabOf(route.name)) as TabId;
  return (
    <MotionProvider motion={!reduced}>
      <NavCtx.Provider value={nav}>
        <div className="x-app has-tabs" data-surface={surface} data-route={route.name} data-demo={snap.profile.demo ? 'on' : 'off'}>
          <GlassBackdrop />
          <main className="x-main" ref={mainRef} tabIndex={-1} aria-live="off">
            <Suspense fallback={loading}>{screen(route)}</Suspense>
          </main>
          <TabBar active={tab} onGo={(id) => go(id as RouteName)} risk={snap.profile.demo || snap.reviews.length > 0 || (snap.walletRequests?.length ?? 0) > 0} />
          <CommandPalette commands={commands} open={palette} onOpenChange={setPalette} placeholder="Type an action or a place" />
        </div>
      </NavCtx.Provider>
    </MotionProvider>
  );
}

/** Shown while a screen's code chunk loads (first visit only): the screen's shape, not a bare spinner. */
function ScreenSkeleton() {
  return (
    <div className="x-skel-screen" aria-busy="true">
      <span className="x-skel x-skel--title" />
      <span className="x-skel x-skel--sub" />
      <div className="x-skel-group">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="x-skel-row"><span className="x-skel x-skel--dot" /><span className="x-skel" style={{ width: `${70 - i * 11}%` }} /></span>
        ))}
      </div>
      <p className="om-sr-only" role="status">Loading</p>
    </div>
  );
}

function TabBar({ active, onGo, risk }: { active: TabId; onGo: (id: TabId) => void; risk: boolean }) {
  return (
    <nav className="g-tabbar" aria-label="Main">
      {TABS.map((t) => (
        <button key={t.id} type="button" className="g-tab" aria-current={active === t.id ? 'page' : undefined} onClick={() => onGo(t.id)} data-testid={`tab-${t.id}`}>
          <Icon name={t.icon} />
          <span>{t.label}</span>
          {t.id === 'home' && risk ? <span className="g-tab__dot" aria-label="Something to check" /> : null}
        </button>
      ))}
    </nav>
  );
}

export async function openSidePanel() {
  try {
    // Chromium side panel or Firefox sidebar (src/ui/lib/compat.ts).
    if ((await openSideView()) && document.body.dataset.surface === 'popup') window.close();
  } catch {
    /* not available in this browser */
  }
}

function renderRoute(r: Route) {
  switch (r.name) {
    case 'home': return <Home />;
    case 'protect': return <Protect />;
    case 'privacy': return <Privacy />;
    case 'activity': return <Activity />;
    case 'security': return <Security />;
    case 'proof': return <Proof />;
    case 'swap': return <Swap {...(r.param ? { outAddress: r.param } : {})} />;
    case 'pay':
    case 'send':
    case 'receive': return <Pay initial={r.param === 'receive' || r.name === 'receive' ? 'receive' : 'send'} />;
    case 'more': return <More />;
    case 'bridge': return <Bridge />;
    case 'settings': return <Settings />;
    case 'missions': return <Missions />;
    case 'job': return <JobReview jobId={r.param ?? ''} />;
    case 'vault': return <VaultSetup />;
    case 'vaults': return <VaultHome />;
    case 'recovery': return <Recovery />;
    case 'pair': return <Pair />;
    case 'sites': return <Sites />;
    case 'review': return <SiteReview reviewId={r.param ?? ''} />;
    case 'approve': return <Approve requestId={r.param ?? ''} />;
    case 'diagnostics': return <Diagnostics />;
    case 'watch': return <Watch />;
    case 'wallet': return <WalletHome />;
    case 'walletNew': return <WalletNew />;
    case 'walletImport': return <WalletImport />;
    case 'walletBackup': return <WalletBackup />;
    case 'walletconnect': return <WalletConnect />;
  }
}

const RAIL: [RouteName, string, string][] = [
  ['swap', 'Swap', 'swap'], ['pay', 'Send & receive', 'pay'], ['bridge', 'Bridge', 'bridge'], ['privacy', 'Privacy', 'privacy'],
  ['proof', 'HoodLock', 'star'], ['protect', 'Vault', 'vault'], ['wallet', 'Wallet', 'wallet'], ['walletconnect', 'WalletConnect', 'link'], ['security', 'Security', 'shield'],
  ['activity', 'Activity', 'activity'], ['vault', 'Device key', 'key'], ['recovery', 'Backup', 'backup'], ['sites', 'Websites', 'globe'],
  ['missions', 'Missions', 'flag'], ['settings', 'Settings', 'settings'],
];
function DashRail() {
  const { route, go } = useNavLocal();
  return (
    <nav className="x-rail" aria-label="Sections">
      <div className="x-rail__brand">
        <OmegaLogo size={26} /> <span>OMEGA</span>
      </div>
      <ol>
        {RAIL.map(([id, label, icon]) => (
          <li key={id}>
            <button type="button" aria-current={route.name === id || (id === 'swap' && route.name === 'home') ? 'page' : undefined} onClick={() => go(id)}>
              <Icon name={icon} /> {label}
            </button>
          </li>
        ))}
      </ol>
      <p className="x-rail__k">
        <kbd className="om-kbd">⌘K</kbd> search actions
      </p>
    </nav>
  );
}

export function ExtensionApp({ surface }: { surface: Surface }) {
  useEffect(() => {
    document.body.dataset.surface = surface;
  }, [surface]);
  return (
    <AppStateProvider surface={surface}>
      <FeedbackProvider>
        <Shell surface={surface} />
      </FeedbackProvider>
    </AppStateProvider>
  );
}
