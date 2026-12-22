import { useState } from 'react';
import { Stamp } from '@omega/design';
import { getReadableChain } from '@omega/chain';
import { useApp, useLive, useNow } from '../lib/state.tsx';
import { readBalances, type BalanceSet } from '../lib/chain.ts';
import { balanceSubtitle } from '../lib/omega.ts';
import { DEMO } from '../lib/demo.ts';
import { send } from '../lib/client.ts';
import { Maturity, fmt, stateWord, useNav } from '../parts.tsx';
import { Avatar, Icon, Sheet, short } from '../kit.tsx';
import { OmegaLogo } from '../logo.tsx';
import { TokenMark } from '../tokens.tsx';
import { AreaChart, ConfirmTicks, Pulse, type ChartPoint } from '@omega/design/glass';
import { Unreadable } from './Unreadable.tsx';
import { AgentRequests } from './AgentRequests.tsx';
import { useBalanceHistory, useDemoHistory } from '../lib/history.ts';
import { effectiveDark, lockAll, openSidePanel } from '../App.tsx';
import { SIDE_VIEW_LABEL } from '../lib/compat.ts';
import { networkChoices, networkSub } from '../lib/networks.ts';
import { BASE_CHAIN_ID, isNextChain } from '../../shared/baseNetwork.ts';

const IN_TRANSIT = new Set(['authorizing', 'submitted', 'confirming', 'source_submitted', 'source_finalized', 'relaying', 'destination_submitted', 'claim_required']);

/** Thousands separators on the whole part; at most `max` decimals, trailing zeros trimmed (never rounds up). */
function pretty(raw: bigint, decimals: number, max = 4): string {
  const s = fmt(raw, decimals, max);
  const [i = '0', f = ''] = s.replace(/,/g, '').split('.');
  const ff = f.replace(/0+$/, '');
  return `${Number(i).toLocaleString('en-US')}${ff ? `.${ff}` : ''}`;
}

export function Home() {
  const { snap, surface } = useApp();
  const nav = useNav();
  const s = snap!;
  const demo = s.profile.demo;
  const watch = s.profile.watch?.address;
  const chainId = s.profile.chainId;
  const chain = getReadableChain(chainId);
  const [bal, reload] = useLive(!demo && watch ? `bal:${chainId}:${watch}` : null, () => readBalances(chainId, watch!), 30_000);
  const now = useNow(5000, true);
  const [acctOpen, setAcctOpen] = useState(false);

  const w = s.wallet ?? null;
  const ownAccount = w?.accounts.find((a) => watch && a.address.toLowerCase() === watch.toLowerCase());
  const name = demo ? DEMO.vaultName : ownAccount ? ownAccount.label : watch ? (s.profile.watch?.label ?? 'Watched address') : 'Welcome';
  const addr = demo ? DEMO.address : watch;
  const pending = s.jobs.filter((j) => IN_TRANSIT.has(j.job.state));
  const recent = s.jobs.slice(0, 3);
  const data: BalanceSet | undefined = bal.status === 'ok' ? bal.data : bal.status === 'loading' || bal.status === 'error' ? undefined : undefined;
  const prev = bal.status === 'loading' || bal.status === 'error' ? bal.prev : undefined;
  const set = data ?? prev;
  const native = set?.items.find((i) => i.token.address === 'native');
  const ageS = set ? Math.max(0, Math.round((now - set.observedAt) / 1000)) : undefined;

  const alerts: { key: string; tone: 'warn' | 'info' | 'good'; title: string; sub: string; go: () => void; testId: string }[] = [];
  if (demo) alerts.push({ key: 'demo', tone: 'warn', title: '1 thing to check', sub: DEMO.finding.label, go: () => nav.go('security'), testId: 'home-alert-risk' });
  for (const r of s.walletRequests ?? []) alerts.push({ key: r.id, tone: 'warn', title: `${hostOf(r.origin)} is asking`, sub: 'Check and decide. Nothing happens until you approve.', go: () => nav.full({ name: 'approve', param: r.id }), testId: 'home-alert-request' });
  for (const r of s.reviews.slice(0, 2)) alerts.push({ key: r.id, tone: 'warn', title: `Check a request from ${hostOf(r.origin)}`, sub: 'A website wants you to check a transaction.', go: () => nav.full({ name: 'review', param: r.id }), testId: 'home-alert-review' });
  if (w && !w.backedUp) alerts.push({ key: 'backup', tone: 'warn', title: 'Back up your wallet', sub: 'Write down your 24 words. Without them, a lost computer means lost money.', go: () => nav.go('walletBackup'), testId: 'home-alert-backup' });
  if (pending[0]) alerts.push({ key: 'pending', tone: 'info', title: `${pending.length} on the way`, sub: `${pending[0].summary} · ${stateWord(pending[0].job.state)}`, go: () => nav.go('activity'), testId: 'home-alert-pending' });

  const lockedSomething = s.lock === 'unlocked' || (w && !w.locked);
  const nativeNum = native?.raw != null ? Number(fmt(native.raw, 18, 8).replace(/,/g, '')) : undefined;
  const hist = useBalanceHistory(chainId, demo ? undefined : watch, data && nativeNum !== undefined ? nativeNum : undefined, data?.observedAt);
  const demoHist = useDemoHistory(Number(fmt(DEMO.wallet.raw + DEMO.vault.raw, 18, 6).replace(/,/g, '')));
  const series = demo ? demoHist : hist;
  const [scrub, setScrub] = useState<ChartPoint | null>(null);
  const sym = chain?.nativeCurrency.symbol ?? 'ETH';

  return (
    <div className="x-home" data-testid="home">
      <header className="g-hhead">
        {addr ? (
          <button type="button" className="g-acct" onClick={() => setAcctOpen(true)} aria-label={`Account: ${name}. Change account`} data-testid="home-account">
            <span className="g-acct__av"><Avatar address={addr} /></span>
            <span className="g-acct__t">
              <b title={name}>{name}</b>
              <small>{short(addr)}</small>
            </span>
          </button>
        ) : (
          <div className="g-acct" style={{ cursor: 'default' }}>
            <span className="g-acct__av"><OmegaLogo size={20} /></span>
            <span className="g-acct__t"><b>OMEGA</b><small>{chain?.name}</small></span>
          </div>
        )}
        <div className="g-hhead__end">
          <button type="button" className="g-iconbtn" onClick={() => void send('settings.update', { theme: effectiveDark() ? 'paper' : 'graphite' })} aria-label={effectiveDark() ? 'Switch to light mode' : 'Switch to dark mode'} title="Light / dark" data-testid="theme-toggle">
            <Icon name={effectiveDark() ? 'sun' : 'moon'} />
          </button>
          {lockedSomething ? (
            <button type="button" className="g-iconbtn" onClick={() => void lockAll()} aria-label="Lock now" title="Lock now (L)">
              <Icon name="lock" />
            </button>
          ) : null}
          {surface === 'popup' ? (
            <button type="button" className="g-iconbtn" onClick={() => void openSidePanel()} aria-label={SIDE_VIEW_LABEL} title={SIDE_VIEW_LABEL}>
              <Icon name="panel" />
            </button>
          ) : null}
        </div>
      </header>

      <section className="g-card g-card--hero g-sheen" aria-label="Balance" data-testid="home-balance">
        <div className="g-hero__top">
          <span className="g-label">{demo ? 'Practice balance' : watch ? `Balance on ${chain?.name ?? 'this network'}` : 'Your money, one place'}</span>
          {demo ? <Stamp kind="demo" size="sm" /> : watch ? <Maturity level="live" /> : null}
        </div>
        {demo ? (
          <>
            <div className="g-hero__amt"><HeroNum text={scrub ? trimNum(scrub.v) : pretty(DEMO.wallet.raw + DEMO.vault.raw, 18)} /><span className="g-hero__sym">ETH</span></div>
            <div className="g-hero__meta"><span>{scrub ? when(scrub.t) : `${pretty(DEMO.wallet.raw, 18)} ETH wallet · ${pretty(DEMO.vault.raw, 18)} ETH vault`}</span></div>
          </>
        ) : !watch ? (
          <>
            <p className="g-hero__word">Start with a wallet</p>
            <p className="g-sub" style={{ margin: 0 }}>Create one in a minute, bring yours, or just watch an address.</p>
          </>
        ) : native?.raw != null ? (
          <>
            <div className="g-hero__amt"><HeroNum text={scrub ? trimNum(scrub.v) : pretty(native.raw, 18)} /><span className="g-hero__sym">{sym}</span></div>
            <div className="g-hero__meta" data-testid="home-fresh">
              {scrub ? <span>Seen {when(scrub.t)}</span> : <span className="g-fresh">{bal.status === 'error' ? null : <Pulse tone="good" />}{bal.status === 'error' ? `Couldn't refresh · showing ${ageS ?? '?'} s old` : `Updated ${ageS ?? 0} s ago`}</span>}
              {bal.status === 'error' ? <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={reload}>Try again</button> : null}
            </div>
          </>
        ) : bal.status === 'error' ? (
          <>
            <p className="g-hero__word">Can't load right now</p>
            <div className="g-hero__meta">
              <span>The network didn't answer. Your money is fine.</span>
              <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={reload}>Try again</button>
            </div>
          </>
        ) : (
          <>
            <div className="g-hero__amt" aria-busy="true"><span className="om-skeleton" style={{ width: 170, height: 40, display: 'inline-block' }} /></div>
            <div className="g-hero__meta"><span className="om-skeleton" style={{ width: 120, height: 13, display: 'inline-block' }} /></div>
          </>
        )}
        {(demo || native?.raw != null) && series.length >= 3 && series[series.length - 1]!.t - series[0]!.t >= 30 * 60_000 ? (
          <div className="g-hero__chart">
            <AreaChart points={series} height={56} label={demo ? 'Practice balance, last 30 days' : 'Balance seen by this device'} format={(v) => `${trimNum(v)} ${demo ? 'ETH' : sym}`} formatTime={when} onScrub={setScrub} testId="home-chart" />
            <div className="g-chart__axis"><span className="g-micro">{demo ? '30 days · practice' : 'Seen on this device'}</span><span className="g-micro">{when(series[0]!.t)} → now</span></div>
          </div>
        ) : null}
        {!demo && watch && w && !ownAccount ? <p className="x-fine">View only: this address is not one of your wallet accounts.</p> : null}
        {!demo && watch && !w ? <p className="x-fine">View only. Create or import a wallet to send from here.</p> : null}
      </section>

      {watch || demo ? (
        <div className="g-quick" role="group" aria-label="Quick actions">
          <QA icon="send" label="Send" onClick={() => nav.go('send')} ink testId="qa-send" />
          <QA icon="receive" label="Receive" onClick={() => nav.go('receive')} testId="qa-receive" />
          <QA icon="swap" label="Swap" onClick={() => nav.go('swap')} testId="qa-swap" />
          {chainId === BASE_CHAIN_ID || isNextChain(chainId) ? null : <QA icon="bridge" label="Bridge" onClick={() => nav.go('bridge')} testId="qa-bridge" />}
        </div>
      ) : s.unreadable?.includes('wallet') ? (
        <div style={{ marginTop: 12 }}><Unreadable what="wallet" /></div>
      ) : (
        <div className="x-choices" style={{ marginTop: 12 }}>
          <button type="button" className="x-choice x-choice--ink" onClick={() => nav.go('walletNew')} data-testid="home-create">
            <span className="x-choice__n"><Icon name="plus" /></span>
            <span className="x-choice__t"><b>Create a new wallet</b><small>24 secret words, kept locked on this computer.</small></span>
            <Icon name="chevron" size={14} />
          </button>
          <button type="button" className="x-choice" onClick={() => nav.go('walletImport')}>
            <span className="x-choice__n"><Icon name="key" /></span>
            <span className="x-choice__t"><b>I already have a wallet</b><small>Use your recovery words or private key.</small></span>
            <Icon name="chevron" size={14} />
          </button>
          <button type="button" className="x-choice" onClick={() => nav.go('watch')}>
            <span className="x-choice__n"><Icon name="eye" /></span>
            <span className="x-choice__t"><b>Just watch an address</b><small>See balances and risks. Nothing can be moved.</small></span>
            <Icon name="chevron" size={14} />
          </button>
        </div>
      )}

      {alerts.map((a) => (
        <button key={a.key} type="button" className={`g-card g-alert g-press ${a.tone === 'warn' ? 'g-card--warn' : ''} ${a.key === 'pending' ? 'g-scan' : ''}`} onClick={a.go} data-testid={a.testId}>
          <span className={`g-alert__ic ${a.tone === 'info' ? 'g-alert__ic--info' : a.tone === 'good' ? 'g-alert__ic--good' : ''}`}>{a.tone === 'warn' ? '!' : <Icon name="activity" size={18} />}</span>
          <span>
            <b>{a.title}</b>
            <small>{a.sub}</small>
            {a.key === 'pending' && pending[0] ? (
              <span className="g-alert__steps"><ConfirmTicks have={stageOf(pending[0].job.state) + 1} need={5} /><span className="g-micro">Step {stageOf(pending[0].job.state) + 1} of 5</span></span>
            ) : null}
          </span>
          <Icon name="chevron" size={14} className="g-chev" />
        </button>
      ))}

      {(set || demo) && (watch || demo) ? (
        <>
          <h2 className="g-group__title">Tokens</h2>
          <div className="g-group" data-testid="home-tokens">
            {demo ? (
              <>
                <TokenRow chainId={chainId} address="native" sym="ETH" name="Ether · wallet" amount={pretty(DEMO.wallet.raw, 18)} />
                <TokenRow chainId={chainId} address="native" sym="ETH" name="Ether · Omega Vault" amount={pretty(DEMO.vault.raw, 18)} />
                {/* Synthetic demo token address: never a real contract, so it gets a generated picture, not a logo. */}
                <TokenRow chainId={chainId} address={DEMO.token.toLowerCase()} sym="USDC" name="USD Coin · demo" amount="310" trusted />
              </>
            ) : (
              set!.items.map((i) => <TokenRow key={i.token.id} chainId={chainId} address={i.token.address} sym={i.token.symbol} name={balanceSubtitle(chainId, i.token.address, i.token.name)} amount={i.raw == null ? 'Unknown' : pretty(i.raw, i.token.decimals)} />)
            )}
          </div>
        </>
      ) : null}

      {!demo && watch ? <AgentRequests chainId={chainId} owner={watch as `0x${string}`} /> : null}

      {!demo && recent.length ? (
        <>
          <h2 className="g-group__title" style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>Recent</span>
            <button type="button" className="om-btn om-btn--quiet om-btn--sm" style={{ height: 22, padding: '0 6px', fontSize: 13 }} onClick={() => nav.go('activity')}>See all</button>
          </h2>
          <div className="g-group">
            {recent.map((j) => (
              <button key={j.job.id} type="button" className="g-cell" onClick={() => nav.go({ name: 'job', param: j.job.id })}>
                <span className="g-cell__ic"><Icon name={j.job.kind === 'swap' ? 'swap' : j.job.kind.startsWith('bridge') ? 'bridge' : j.job.kind.startsWith('hoodlock') ? 'star' : 'send'} /></span>
                <span className="g-cell__t"><b>{j.summary}</b><small className="g-fresh">{IN_TRANSIT.has(j.job.state) ? <Pulse /> : null}{stateWord(j.job.state)}</small></span>
                <span className="g-cell__end"><Icon name="chevron" size={14} className="g-chev" /></span>
              </button>
            ))}
          </div>
        </>
      ) : null}

      <button type="button" className="g-card g-alert" onClick={() => nav.go('protect')} style={{ marginTop: 16 }} data-testid="home-vault">
        <span className="g-cell__ic g-cell__ic--ink" style={{ borderRadius: 12 }}><Icon name="vault" /></span>
        <span>
          <b>Omega Vault</b>
          <small>Money that only your devices can move. Post-quantum keys.</small>
        </span>
        <Maturity feature="pq-vault" />
      </button>

      <AccountSheet open={acctOpen} onClose={() => setAcctOpen(false)} />
    </div>
  );
}

/** Lifecycle steps shown as blocks: checked → wallet → sent → confirming → confirmed. The state word sits next to them. */
function stageOf(state: string): number {
  if (state === 'authorizing') return 1;
  if (state === 'submitted' || state === 'source_submitted') return 2;
  if (state === 'confirming' || state === 'source_finalized' || state === 'relaying' || state === 'destination_submitted' || state === 'claim_required') return 3;
  if (state === 'finalized' || state === 'destination_finalized') return 4;
  return 0;
}

function trimNum(v: number): string {
  return v.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function when(t: number): string {
  const d = Date.now() - t;
  if (d < 90_000) return 'just now';
  if (d < 3_600_000) return `${Math.round(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)} h ago`;
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Big tabular number; decimals a shade lighter so the whole part reads first. */
function HeroNum({ text }: { text: string }) {
  const [i, f] = text.split('.');
  return (
    <span className="g-hero-num" data-testid="home-amount">
      {i}
      {f ? <span className="g-dec">.{f}</span> : null}
    </span>
  );
}

function hostOf(origin: string) {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function QA({ icon, label, onClick, ink, testId }: { icon: string; label: string; onClick: () => void; ink?: boolean; testId: string }) {
  return (
    <button type="button" className={`g-qa ${ink ? 'g-qa--ink' : ''}`} onClick={onClick} data-testid={testId}>
      <span className="g-qa__ic"><Icon name={icon} /></span>
      {label}
    </button>
  );
}

/** A balance row. Registry tokens (ETH, WETH, USDG, $OMEGA) are trusted by address; the picture is the shared TokenIcon. */
function TokenRow({ chainId, address, sym, name, amount, trusted }: { chainId: number; address: string; sym: string; name: string; amount: string; trusted?: boolean }) {
  return (
    <div className="g-cell" style={{ cursor: 'default' }} data-testid="home-token-row" title={address === 'native' ? `${sym} · native asset` : `${sym} · ${address}`}>
      <TokenMark chainId={chainId} address={address} symbol={sym} name={name} size={36} {...(trusted ? { trusted } : {})} />
      <span className="g-cell__t"><b>{sym}</b><small>{name}</small></span>
      <span className="g-cell__end"><b className="g-num">{amount}</b></span>
    </div>
  );
}

/** Switch between wallet accounts and the watched address; add an account; network. */
function AccountSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const w = s.wallet;
  const watch = s.profile.watch?.address?.toLowerCase();
  const [busy, setBusy] = useState(false);
  return (
    <Sheet open={open} onClose={onClose} title="Accounts" testId="account-sheet">
      {w ? (
        <div className="g-group">
          {w.accounts.map((a) => (
            <button
              key={a.address}
              type="button"
              className="g-cell"
              onClick={() => {
                void send('wallet.selectAccount' as never, { address: a.address } as never).then(onClose, onClose);
              }}
            >
              <span className="g-acct__av"><Avatar address={a.address} /></span>
              <span className="g-cell__t"><b>{a.label}</b><small className="om-data">{short(a.address, 6)}</small></span>
              <span className="g-cell__end">{a.address.toLowerCase() === watch ? <Icon name="check" size={18} /> : null}</span>
            </button>
          ))}
        </div>
      ) : (
        <p className="g-sub">You don't have a wallet in Omega yet. You're watching an address: you can see it, not move it.</p>
      )}
      <div className="x-actions" style={{ marginTop: 0 }}>
        {w ? (
          <button
            type="button"
            className="om-btn om-btn--outline"
            disabled={busy || w.locked}
            onClick={async () => {
              setBusy(true);
              await send('wallet.addAccount' as never, {} as never).catch(() => undefined);
              setBusy(false);
            }}
          >
            {w.locked ? 'Unlock to add an account' : 'Add an account'}
          </button>
        ) : (
          <button type="button" className="om-btn om-btn--ink" onClick={() => { onClose(); nav.go('walletNew'); }}>Create a wallet</button>
        )}
        <button type="button" className="om-btn om-btn--quiet" onClick={() => { onClose(); nav.go('wallet'); }}>Manage wallet</button>
      </div>
      <h3 className="g-group__title" style={{ margin: '6px 4px 0' }}>Network</h3>
      <div className="g-group">
        {networkChoices().map((id) => (
          <button key={id} type="button" className="g-cell" onClick={() => void send('chain.select', { chainId: id }).then(onClose)} data-testid={`net-${id}`}>
            <span className="g-cell__ic"><Icon name="globe" /></span>
            <span className="g-cell__t"><b>{getReadableChain(id)?.name}</b><small>{networkSub(id)}</small></span>
            <span className="g-cell__end">{s.profile.chainId === id ? <Icon name="check" size={18} /> : null}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}
