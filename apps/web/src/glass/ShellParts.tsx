/**
 * Omega Glass shell parts: live chain ticker, theme switch, wallet card, activity drawer, mobile tab bar and the More
 * sheet. Wallet and job logic is the existing controller's; these only present it.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Sheet, Stamp } from '@omega/design';
import { explorerTxUrl, getReadableChain } from '@omega/chain';
import { useJobs, useSettings, useView, useWallet } from '../app/hooks.ts';
import { Link, cx, fmtTime, JOB_STATE_WORD } from '../app/ui.tsx';
import { ENV_INFO, DEV_SETTINGS, updateSettings, type Settings } from '../state/settings.ts';
import { walletController } from '../state/app.ts';
import { chainLabel } from '../wallet/walletController.ts';
import { isPending } from '../jobs/jobStore.ts';
import { Avatar } from './Avatar.tsx';
import { useChainPulse } from './chainPulse.ts';
import { Icon, type IconName } from './icons.tsx';
import { NAV, NAV_ADMIN, NAV_FOOT, TABS, isActive } from './nav.ts';
import { OmegaWalletEntry, OmegaWalletStatus, openConnectWallet } from '../components/OmegaWallet.tsx';
import { BUILTIN_WALLET_UUID } from '../wallet/builtin/provider.ts';
import { createStore, useStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import { z } from 'zod';

/* ------------------------------------------------------------------------------------------------ chain ticker */

const CHAIN_SHORT: Record<number, string> = { 4663: 'Robinhood Chain', 46630: 'RH Testnet', 31337: 'Local devnet' };

/** Latest block of the selected network, ticking as blocks land. Not a live region (it would chatter). */
export function ChainTicker({ compact }: { compact?: boolean }) {
  const p = useChainPulse();
  const v = useView();
  const name = CHAIN_SHORT[v.chainId] ?? getReadableChain(v.chainId)?.name ?? `Chain ${v.chainId}`;
  const block = p.chainId === v.chainId ? p.block : undefined;
  const live = p.status === 'live' && p.chainId === v.chainId;
  const digits = block !== undefined ? block.toLocaleString('en-US') : '…';
  const head = digits.slice(0, Math.max(0, digits.length - 3));
  const tail = digits.slice(Math.max(0, digits.length - 3));
  const rate = p.intervalMs !== undefined && p.intervalMs < 60_000 ? (p.intervalMs < 1000 ? `${Math.round(p.intervalMs)} ms` : `${(p.intervalMs / 1000).toFixed(1)} s`) : null;
  const title = live ? `${name} (chain ${v.chainId}) · latest block ${digits}${rate ? ` · about one block every ${rate}` : ''} · from ${p.source ?? 'RPC'}` : p.status === 'error' ? `${name}: the network did not answer. Balances may be out of date.` : `${name}: connecting…`;
  return (
    <span className={cx('g-ticker', compact && 'g-ticker--compact', live ? 'is-live' : p.status === 'error' ? 'is-error' : 'is-idle')} title={title} aria-label={title}>
      <span className="g-ticker__dot" key={live ? digits : 'x'} aria-hidden="true" />
      {compact ? null : <span className="g-ticker__name">{name}</span>}
      <span className="g-ticker__block" aria-hidden="true">
        <span className="g-ticker__hash">#</span>
        {head}
        <span className="g-ticker__tail" key={tail}>
          {tail}
        </span>
      </span>
      {!compact && rate ? (
        <span className="g-ticker__rate" aria-hidden="true">
          {rate}
        </span>
      ) : null}
    </span>
  );
}

/* ------------------------------------------------------------------------------------------------ theme */

const THEME_NEXT: Record<Settings['theme'], Settings['theme']> = { system: 'paper', paper: 'graphite', graphite: 'system' };
const THEME_WORD: Record<Settings['theme'], string> = { system: 'Auto', paper: 'Light', graphite: 'Dark' };
const THEME_ICON: Record<Settings['theme'], IconName> = { system: 'auto', paper: 'sun', graphite: 'moon' };

export function ThemeButton() {
  const s = useSettings();
  const next = THEME_NEXT[s.theme];
  return (
    <button type="button" className="g-iconbtn" onClick={() => updateSettings({ theme: next })} aria-label={`Theme: ${THEME_WORD[s.theme]}. Switch to ${THEME_WORD[next]}`} title={`Theme: ${THEME_WORD[s.theme]}`}>
      <Icon name={THEME_ICON[s.theme]} size={18} />
    </button>
  );
}

export function ThemeSegment() {
  const s = useSettings();
  return (
    <div className="g-seg" role="group" aria-label="Theme">
      {(['system', 'paper', 'graphite'] as const).map((t) => (
        <button key={t} type="button" aria-pressed={s.theme === t} onClick={() => updateSettings({ theme: t })}>
          <Icon name={THEME_ICON[t]} size={16} />
          {THEME_WORD[t]}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ wallet */

export function WalletCard() {
  const w = useWallet();
  const v = useView();
  const s = useSettings();
  if (w.status === 'connected' && w.account) {
    const short = `${w.account.slice(0, 6)}…${w.account.slice(-4)}`;
    return (
      <div className="g-wallet is-connected" aria-label="Connected wallet">
        <div className="g-wallet__id">
          <span className="g-wallet__avatar">
            <Avatar address={w.account} size={30} />
          </span>
          <span className="g-wallet__t">
            <span className="g-wallet__acct">{s.revealAddresses ? w.account : short}</span>
            <span className={cx('g-wallet__chain', v.wrongNetwork && 'is-warn')}>
              {w.wallets.find((x) => x.uuid === w.selected)?.name ?? 'Browser wallet'} · {chainLabel(w.chainId)}
              {v.wrongNetwork ? ` · this page uses ${ENV_INFO[s.environment].chainId}` : ''}
            </span>
          </span>
        </div>
        <OmegaWalletStatus />
        <div className="g-wallet__acts">
          {v.wrongNetwork ? (
            <button type="button" className="om-btn om-btn--outline om-btn--sm" onClick={() => void walletController().switchNetwork(v.chainId).catch(() => undefined)}>
              Switch to {ENV_INFO[s.environment].short}
            </button>
          ) : null}
          <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={() => walletController().disconnect()}>
            Disconnect
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="g-wallet">
      <p className="g-wallet__k">
        <Icon name="wallet" size={16} /> {w.status === 'connecting' ? 'Connecting…' : 'No wallet connected'}
      </p>
      {s.watched ? (
        <div className="g-wallet__watchrow">
          <p className="g-wallet__watch">Watching {s.watched.slice(0, 6)}…{s.watched.slice(-4)} (view only)</p>
          <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={() => updateSettings({ watched: null })}>
            Stop viewing
          </button>
        </div>
      ) : null}
      <OmegaWalletEntry />
      <button type="button" className="om-btn om-btn--outline om-btn--sm g-wallet__connect" onClick={openConnectWallet}>
        Connect wallet
      </button>
      {w.error ? (
        <p className="g-wallet__err" role="alert">
          {w.error.code === 'user_rejected' ? 'Connection request declined in the wallet.' : w.error.message}
        </p>
      ) : null}
    </div>
  );
}

/** Compact account button for the mobile top bar; opens the wallet sheet. */
export function WalletPill({ onOpen }: { onOpen: () => void }) {
  const w = useWallet();
  const connected = w.status === 'connected' && w.account;
  return (
    <button type="button" className={cx('g-pill', connected && 'is-on')} onClick={onOpen} aria-label={connected ? `Wallet ${w.account!.slice(0, 6)}…${w.account!.slice(-4)}` : 'Wallet: not connected'}>
      {connected ? <Avatar address={w.account!} size={20} /> : <Icon name="wallet" size={18} />}
      <span className="g-pill__t">{connected ? `${w.account!.slice(0, 6)}…${w.account!.slice(-4)}` : 'Connect'}</span>
    </button>
  );
}

/* ------------------------------------------------------------------------------------------------ activity */

const STATE_WORD: Record<string, string> = {
  draft: 'draft',
  validating: 'checking',
  quoted: 'priced',
  simulated: 'test-run done',
  review: 'in review',
  authorizing: 'waiting for wallet',
  submitted: 'sent, waiting to confirm',
  confirming: 'confirmed',
  finalizing: 'almost confirmed',
  finalized: 'confirmed',
  rejected: 'rejected',
  failed: 'failed',
  expired: 'expired',
};

/**
 * Transactions of the connected account still waiting for the network (owner 2026-12-17: "3 waiting to confirm"
 * showed with no wallet connected). "Status unknown" ones are not counted as waiting.
 */
export function usePendingCount(): number {
  const all = useJobs();
  const v = useView();
  const me = v.account?.toLowerCase();
  if (!me) return 0;
  return all.filter((j) => isPending(j.job) && j.job.state !== 'unknown' && j.job.material.chainId === v.chainId && j.job.material.from.toLowerCase() === me).length;
}

/** "Clear" hides finished items from the panel up to this time; the Activity page still lists them. */
const clearedAt = createStore<number>(load('activityClearedAt', z.number().int().nonnegative(), 0));
clearedAt.subscribe(() => save('activityClearedAt', clearedAt.get()));

export const NOTE_WORD: Record<string, string> = {
  rejected: 'Cancelled',
  failed: 'Failed',
  expired: 'Expired',
  dropped: 'Dropped',
  replaced: 'Replaced',
  confirming: 'Confirmed',
  finalized: 'Confirmed',
  destination_finalized: 'Arrived',
  refunded: 'Refunded',
  unknown: 'Status unknown',
  authorizing: 'Waiting for wallet',
  submitted: 'Confirming',
  source_submitted: 'On its way',
  source_finalized: 'On its way',
  relaying: 'On its way',
  destination_submitted: 'Arriving',
  claim_required: 'Needs a claim',
};

const chainWord = (id: number) => (id === 4663 ? 'Robinhood Chain' : id === 1 ? 'Ethereum' : getReadableChain(id)?.name ?? `chain ${id}`);

/** Plain titles: "Deposit with Across to chain 1" → "Bridge to Ethereum · Across". */
export function noteTitle(title: string): string {
  const m = title.match(/^Deposit with (\w+) to chain (\d+)$/);
  return m ? `Bridge to ${chainWord(Number(m[2]))} · ${m[1]}` : title;
}

export type Tone = 'wait' | 'done' | 'warn' | 'off';
export const toneOf = (st: string): Tone =>
  st === 'confirming' || st === 'finalized' || st === 'destination_finalized'
    ? 'done'
    : st === 'failed' || st === 'refunded' || st === 'claim_required' || st === 'unknown'
      ? 'warn'
      : st === 'rejected' || st === 'expired' || st === 'dropped' || st === 'replaced' || st === 'draft' || st === 'review' || st === 'quoted' || st === 'simulated' || st === 'validating'
        ? 'off'
        : 'wait';

/** Recent transactions, newest first: waiting ones on top, then the rest. "Clear" empties the finished ones. */
export function ActivityTape() {
  const all = useJobs();
  const cleared = useStore(clearedAt);
  const items = useMemo(
    () =>
      all
        .filter((j) => j.job.state !== 'draft')
        .map((j) => {
          const st = j.job.state;
          const h = j.job.txHash ?? j.job.sourceTxHash;
          const href = h && j.job.material.chainId !== 31337 ? explorerTxUrl(j.job.material.chainId, h as `0x${string}`) : undefined;
          return { id: j.job.id, at: j.job.updatedAt, title: noteTitle(j.meta.title), word: NOTE_WORD[st] ?? JOB_STATE_WORD[st] ?? STATE_WORD[st] ?? st, tone: toneOf(st), href, local: j.meta.environment === 'local' };
        })
        .sort((a, b) => b.at - a.at),
    [all],
  );
  const waiting = items.filter((x) => x.tone === 'wait');
  const earlier = items.filter((x) => x.tone !== 'wait' && x.at > cleared).slice(0, 20);
  const row = (x: (typeof items)[number]) => (
    <li key={x.id} className={cx('g-note', `is-${x.tone}`)}>
      <span className="g-note__dot" aria-hidden="true" />
      <div className="g-note__main">
        <p className="g-note__t">{x.title}</p>
        <p className="g-note__s">
          <span className="g-note__w">{x.word}</span>
          {x.local ? <span> · local devnet</span> : null}
          {x.href ? (
            <a href={x.href} target="_blank" rel="noreferrer noopener" className="g-note__a">
              Explorer
            </a>
          ) : null}
        </p>
      </div>
      <time className="g-note__time" dateTime={new Date(x.at).toISOString()}>
        {fmtWhen(x.at)}
      </time>
    </li>
  );
  if (!waiting.length && !earlier.length) return <p className="g-notes__empty">No notifications. Your transactions show up here.</p>;
  return (
    <div className="g-notes">
      {waiting.length ? (
        <section>
          <h3 className="g-notes__h">Waiting</h3>
          <ul className="g-notes__list">{waiting.map(row)}</ul>
        </section>
      ) : null}
      {earlier.length ? (
        <section>
          <div className="g-notes__hrow">
            <h3 className="g-notes__h">Earlier</h3>
            <button type="button" className="g-notes__clear" onClick={() => clearedAt.set(Date.now())} data-testid="activity-clear">
              Clear
            </button>
          </div>
          <ul className="g-notes__list">{earlier.map(row)}</ul>
        </section>
      ) : null}
    </div>
  );
}

/** "21:36" today, "Yesterday", or "12 Dec". */
function fmtWhen(at: number): string {
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(at);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/* ------------------------------------------------------------------------------------------------ nav */

export function NavLink({ to, icon, label, current, onNavigate, badge, match }: { to: string; icon: IconName; label: string; current: string; onNavigate?: () => void; badge?: number; match?: readonly string[] }) {
  const active = isActive({ to, ...(match ? { match } : {}) }, current);
  return (
    <Link to={to} className={cx('g-nav__a', active && 'is-active')} aria-current={active ? 'page' : undefined} onClick={onNavigate}>
      <Icon name={icon} size={18} />
      <span className="g-nav__l">{label}</span>
      {badge ? <span className="g-nav__badge" aria-label={`${badge} waiting`}>{badge}</span> : null}
    </Link>
  );
}

export function SideNav({ current, pending }: { current: string; pending: number }) {
  return (
    <nav className="g-nav" aria-label="Main">
      {NAV.map((g) => (
        <div key={g.title || 'home'} className="g-nav__group">
          {g.title ? <p className="g-nav__g">{g.title}</p> : null}
          <ul>
            {g.items.map((i) => (
              <li key={i.to}>
                <NavLink {...i} current={current} {...(i.to === '/activity' && pending ? { badge: pending } : {})} />
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className="g-nav__group g-nav__group--foot">
        <ul>
          {NAV_FOOT.map((i) => (
            <li key={i.to}>
              <NavLink {...i} current={current} />
            </li>
          ))}
        </ul>
      </div>
    </nav>
  );
}

export function TabBar({ current, onMore, moreOpen, pending }: { current: string; onMore: () => void; moreOpen: boolean; pending: number }) {
  const inTabs = TABS.some((t) => isActive(t, current));
  return (
    <nav className="g-tabbar g-tabbar--web" aria-label="Tabs">
      {TABS.map((t) => {
        const active = isActive(t, current);
        return (
          <Link key={t.to} to={t.to} className="g-tab" aria-current={active ? 'page' : undefined}>
            <Icon name={t.icon} size={23} />
            <span>{t.label}</span>
            {t.to === '/activity' && pending ? <span className="g-tab__dot" aria-label={`${pending} waiting`} /> : null}
          </Link>
        );
      })}
      <button type="button" className="g-tab" aria-current={!inTabs || moreOpen ? 'page' : undefined} aria-expanded={moreOpen} aria-haspopup="dialog" onClick={onMore}>
        <Icon name="grid" size={23} />
        <span>More</span>
      </button>
    </nav>
  );
}

/** Everything else, as a native-feeling grouped list in a bottom sheet (mobile). */
export function MoreSheet({ open, onClose, current, team = false }: { open: boolean; onClose: () => void; current: string; team?: boolean }) {
  const tabTargets = new Set(TABS.map((t) => t.to));
  const groups = NAV.map((g) => ({ ...g, items: g.items.filter((i) => !tabTargets.has(i.to)) })).filter((g) => g.items.length);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);
  return (
    <Sheet open={open} onClose={onClose} title="Everything" lazy className="g-more">
      <div className="g-more__body">
        {groups.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <p className="g-group__title">{g.title}</p>
            <div className="g-group">
              {g.items.map((i) => (
                <MoreCell key={i.to} item={i} current={current} />
              ))}
            </div>
          </section>
        ))}
        <section aria-label="Look and feel">
          <p className="g-group__title">Look</p>
          <div className="g-more__theme">
            <ThemeSegment />
          </div>
        </section>
        <section aria-label="System">
          <p className="g-group__title">System</p>
          <div className="g-group">
            {[...NAV_FOOT, ...NAV_ADMIN.filter((i) => team || !i.to.startsWith('/admin'))].map((i) => (
              <MoreCell key={i.to} item={i} current={current} />
            ))}
          </div>
        </section>
      </div>
    </Sheet>
  );
}

function MoreCell({ item, current }: { item: (typeof NAV_FOOT)[number]; current: string }) {
  const active = isActive(item, current);
  return (
    <Link to={item.to} className={cx('g-cell', active && 'is-active')} aria-current={active ? 'page' : undefined}>
      <span className="g-cell__ic">
        <Icon name={item.icon} size={19} />
      </span>
      <span className="g-cell__t">
        <b>{item.label}</b>
        <small>{item.hint}</small>
      </span>
      <span className="g-cell__end">
        <Icon name="chevron" size={14} />
      </span>
    </Link>
  );
}

/** Environment chip: which network the app is reading. Links to the (deliberate) switch in Settings. */
export function EnvChip() {
  const s = useSettings();
  // The live site is always on mainnet (no network choice), so the chip is only shown in developer builds.
  if (!DEV_SETTINGS) return null;
  return (
    <Link to="/settings#environment" className={cx('g-env', `g-env--${s.environment}`)} aria-label={`Environment: ${ENV_INFO[s.environment].label}. Change in Settings.`}>
      <span className="g-env__dot" aria-hidden="true" />
      {ENV_INFO[s.environment].short}
    </Link>
  );
}
