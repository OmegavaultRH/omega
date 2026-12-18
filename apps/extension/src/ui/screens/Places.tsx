import { Address, Button, MissionList, ProofTape, Receipt, Row, RuledList, Stamp, type TapeEvent } from '@omega/design';
import { explorerAddressUrl, explorerTxUrl, formatBps, getChain, HOODLOCK_DEPLOYMENTS, resolveOmegaFee } from '@omega/chain';
import { economicsState, getFeature, MISSIONS, PRIVACY_ADDON_LIVE, OMEGA_TOKEN_TEXT, omegaToken, ponsTokenUrl, translate } from '@omega/domain';
import { useApp, useLive } from '../lib/state.tsx';
import { ownedLocks, rc, tokensFor } from '../lib/chain.ts';
import { send } from '../lib/client.ts';
import { DEMO } from '../lib/demo.ts';
import { DemoBand, ExtLink, Maturity, Note, ScreenHeader, Section, Source, fmt, stateWord, useNav } from '../parts.tsx';
import { LockPanel, LockRowActions } from './HoodLock.tsx';
import { PrivacyIncoming, PrivacyReceive, PrivacySend } from './PrivacyActions.tsx';
import { useState } from 'react';
import { Cell, Empty, Group, Icon, Sheet } from '../kit.tsx';
import { Pulse } from '@omega/design/glass';
import { webPrivacyUrl } from '../lib/privacy.ts';
import { TokenChip, TokenMark, TokenPair } from '../tokens.tsx';
import { jobTokens, type TokenRefLite } from '../lib/tokenCall.ts';

/** The vault withdrawal fee line: the LIVE rate from Omega's fee table on Robinhood Chain (never a guessed rate). */
function vaultFeeText(r: { status: string; data?: { bps: number; deployed: boolean } }): string {
  const tail = 'always shown before you approve. Putting money in has none.';
  if (r.status === 'ok' && r.data?.deployed) return r.data.bps > 0 ? `Taking money out has a ${formatBps(r.data.bps)} Omega fee (read live from Omega's fee table), ${tail}` : `Taking money out has no Omega fee right now (read live from Omega's fee table). Any fee is ${tail}`;
  if (r.status === 'error') return `Couldn't read the live Omega fee. Taking money out has an Omega fee, ${tail}`;
  return `Reading the live Omega fee… Any fee on taking money out is ${tail}`;
}

// ---------------------------------------------------------------------------------------------------- Protect (Omega Vault)
export function Protect() {
  const [vaultFee] = useLive('fee:4663:VAULT_WITHDRAW', () => resolveOmegaFee(rc(4663), 'VAULT_WITHDRAW'));
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const watch = s.profile.watch?.address;
  return (
    <div className="x-screen" data-testid="vault-screen">
      <ScreenHeader title="Omega Vault" kicker={<Maturity feature="pq-vault" />} />
      {s.profile.demo ? <DemoBand /> : null}
      <p className="x-lede">A vault is a safe for your money. Money inside can only move when your own devices approve, with keys built to resist future quantum computers. Your normal wallet key alone can't take it out.</p>
      <div className="x-flowmap" aria-label="Protection path">
        <div className="x-flowmap__from">
          <span className="x-micro">From your wallet</span>
          <b>{watch ? `${watch.slice(0, 6)}…${watch.slice(-4)}` : 'No address yet'}</b>
          <small>One key can move it</small>
        </div>
        <div className="x-flowmap__arrow" aria-hidden="true" />
        <div className="x-flowmap__to">
          <span className="x-micro">Into the vault</span>
          <b>{getFeature('pq-vault').availability}</b>
          <small>Only your devices can move it</small>
        </div>
      </div>
      <Group title="What you'll do here">
        <Cell icon="plus" title="Create your vault" sub="One tap, signed by your wallet" end={<Maturity feature="pq-vault" />} chevron={false} />
        <Cell icon="receive" title="Put money in" sub="From your wallet, any time" end={<Maturity feature="pq-vault" />} chevron={false} />
        <Cell icon="send" title="Take money out" sub="Approved by your device key, here in Omega" end={<Maturity feature="pq-vault" />} chevron={false} />
        <Cell icon="phone" title="Link another device" sub="Link this browser to your vault" end={<Maturity feature="device-authorization" />} onClick={() => nav.go('pair')} />
        <Cell icon="x" title="Remove a device" sub="Lost a phone or laptop? Your other device removes it on the website" end={<Maturity feature="device-authorization" />} chevron={!!WEB_APP} testId="vault-remove-device" {...(WEB_APP ? { onClick: () => void chrome.tabs.create({ url: new URL('/vaults', WEB_APP).toString() }) } : {})} />
        <Cell icon="backup" title="Replace the recovery kit" sub="Make a new kit on the website; the old one stops working" end={<Maturity feature="vault-recovery" />} chevron={!!WEB_APP} testId="vault-replace-kit" {...(WEB_APP ? { onClick: () => void chrome.tabs.create({ url: new URL('/vaults', WEB_APP).toString() }) } : {})} />
      </Group>
      <Group title="Get ready now">
        <Cell icon="key" ink={s.lock === 'no_key'} title="Device key" sub={s.lock === 'no_key' ? 'Create it now: it will approve vault withdrawals' : `${s.vault?.label} · ${s.lock === 'unlocked' ? 'unlocked' : 'locked'}`} end={s.lock === 'no_key' ? null : <Maturity feature="local-key-storage" />} onClick={() => nav.go('vault')} testId="vault-devicekey" />
        <Cell icon="backup" title="Recovery kit" sub={s.recovery.verifiedAt ? 'Saved and checked' : s.recovery.recoveryKeyHash ? 'Saved, not checked yet' : 'A file that restores your device key'} onClick={() => nav.go('recovery')} />
      </Group>
      <Section title="Good to know">
        <RuledList dense>
          <Row label="Who can move it" value="Only your device key(s). This applies to money inside the vault." data={false} />
          <Row label="What stays the same" value="Money in your normal wallet is exactly as safe as it is today." data={false} />
          <Row label="Fees" value={vaultFeeText(vaultFee as { status: string; data?: { bps: number; deployed: boolean } })} data={false} />
        </RuledList>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Privacy
const POOL_ACTIONS: { id: string; icon: string; title: string; sub: string; tab: 'send' | 'receive' | 'exit' }[] = [
  { id: 'deposit', icon: 'pool', title: 'Put money in the pool', sub: 'Your deposit joins everyone else\'s', tab: 'receive' },
  { id: 'withdraw', icon: 'send', title: 'Take money out', sub: 'To a fresh address nobody links to you', tab: 'send' },
  { id: 'exit', icon: 'exit', title: 'Emergency exit', sub: 'Always get your money back, even if Omega is gone', tab: 'exit' },
  { id: 'notes', icon: 'doc', title: 'Your secret notes and backup', sub: 'The receipts that prove which money is yours', tab: 'receive' },
];

export function Privacy() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const compact = nav.surface === 'popup';
  const [sheet, setSheet] = useState<(typeof POOL_ACTIONS)[number] | null>(null);
  const rows: [string, string, string][] = [
    ['The address that pays in', 'Everyone', 'Everyone'],
    ['How much goes in', 'Everyone', 'Everyone'],
    ['That money in and money out are the same person', 'Everyone', 'Nobody'],
    ['The address that receives', 'Everyone', 'Everyone'],
    ['Your secret receipt', 'n/a', 'Only you'],
  ];
  return (
    <div className="x-screen" data-testid="privacy-screen">
      <ScreenHeader title="Privacy" />
      {s.profile.demo ? <DemoBand /> : null}
      <p className="x-lede">Pay and get paid without showing the whole world your history.</p>
      <Group title="Private payments">
        <Cell icon="send" ink title="Send privately" sub="To a private address or a receive code" onClick={() => nav.go({ name: 'pay', param: 'send' })} testId="privacy-send" />
        <Cell icon="receive" title="Receive privately" sub="Your private address, as text or a QR code" onClick={() => nav.go({ name: 'pay', param: 'receive' })} testId="privacy-receive" />
        {compact ? <Cell icon="search" title="Check for private payments" sub="Opens the full page" onClick={() => nav.full('privacy')} testId="x-privacy-full" /> : null}
      </Group>
      {!compact ? (
        <>
          <Section title="Send privately">
            <PrivacySend />
          </Section>
          <PrivacyReceive compact={false} />
          <PrivacyIncoming />
        </>
      ) : null}
      <Group title={<span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>Privacy pool <Maturity feature="privacy-pools" /></span>} testId="privacy-pool">
        {POOL_ACTIONS.map((a) => (
          <Cell key={a.id} icon={a.icon} title={a.title} sub={a.sub} onClick={() => setSheet(a)} testId={`pool-${a.id}`} />
        ))}
      </Group>
      <Section title="Who can see what">
        <table className="x-vis">
          <thead>
            <tr>
              <th scope="col">What</th>
              <th scope="col">Normal</th>
              <th scope="col">Pool</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([f, a, b]) => (
              <tr key={f}>
                <th scope="row">{f}</th>
                <td className="is-courtyard">{a}</td>
                <td className={b.startsWith('Nobody') || b.startsWith('Only') ? 'is-walled' : 'is-courtyard'}>{b}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Sheet open={!!sheet} onClose={() => setSheet(null)} title={sheet?.title ?? ''} testId="pool-sheet">
        <Maturity feature="privacy-pools" />
        <p className="g-sub" style={{ margin: 0 }}>A privacy pool is a big shared box. Many people put money in; later you take yours out to a new address. People see money going in and out, but not which one was yours.</p>
        <p className="g-sub" style={{ margin: 0 }}>{PRIVACY_ADDON_LIVE ? 'Privacy pools are live on Robinhood Chain on the Omega website. Private payments to a private address work here too (Send privately).' : 'Privacy pools are coming soon to Robinhood Chain. Private payments to a private address work today (Send privately).'}</p>
        {WEB_APP && sheet ? (
          <Button variant="outline" onClick={() => void chrome.tabs.create({ url: webPrivacyUrl(WEB_APP, sheet.tab) })}>
            Learn more on the Omega website
          </Button>
        ) : null}
        <Button variant="ink" onClick={() => setSheet(null)}>OK</Button>
      </Sheet>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Activity
function useTapeEvents(): TapeEvent[] {
  const { snap } = useApp();
  const s = snap!;
  return s.profile.demo
    ? [
        { id: 'd1', stage: 'pending', label: 'Deposit 0.5000 ETH · waiting to confirm · demo', time: 'n/a' },
        { id: 'd3', stage: 'finding', finding: 1, label: 'An app can spend all your USDC · demo', time: 'n/a' },
        { id: 'd2', stage: 'final', label: 'Deposit 2.9000 ETH · confirmed · demo', block: DEMO.finalBlock.toLocaleString('en-US'), time: 'n/a' },
      ]
    : s.jobs.map((j) => ({
        id: j.job.id,
        stage: j.job.state === 'finalized' || j.job.state === 'source_finalized' ? 'final' : ['failed', 'rejected', 'dropped', 'replaced'].includes(j.job.state) ? 'unknown' : ['review', 'quoted', 'validating', 'simulated', 'draft'].includes(j.job.state) ? 'info' : 'pending',
        label: `${j.summary} · ${stateWord(j.job.state)}`,
        ...(j.job.confirmedBlock ? { block: Number(j.job.confirmedBlock).toLocaleString('en-US') } : {}),
        ...(j.job.txHash && explorerTxUrl(j.job.material.chainId, j.job.txHash) ? { href: explorerTxUrl(j.job.material.chainId, j.job.txHash)!, linkLabel: `${j.job.txHash.slice(0, 10)}…` } : {}),
        time: new Date(j.job.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      }) as TapeEvent);
}

const IN_TRANSIT = new Set(['authorizing', 'submitted', 'confirming', 'source_submitted', 'source_finalized', 'relaying', 'destination_submitted', 'claim_required']);

function JobList({ only }: { only?: 'pending' }) {
  const { snap } = useApp();
  const nav = useNav();
  const jobs = snap!.jobs.filter((j) => !only || IN_TRANSIT.has(j.job.state));
  if (snap!.profile.demo || !jobs.length) return null;
  return (
    <ul className="x-jobs">
      {jobs.map((j) => (
        <li key={j.job.id}>
          <button type="button" className="x-jobrow" onClick={() => nav.go({ name: 'job', param: j.job.id })}>
            <span>{j.summary}</span>
            <span className="x-micro" title={j.job.state}>{stateWord(j.job.state)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Activity row picture: the token(s) the transaction moves (two overlapped for a swap), else the kind of action. */
function JobPicture({ kind, toks }: { kind: string; toks: TokenRefLite[] }) {
  if (toks.length >= 2) return <TokenPair a={toks[0]!} b={toks[1]!} size={36} />;
  if (toks.length === 1) return <TokenMark {...toks[0]!} size={36} />;
  return <span className="g-cell__ic"><Icon name={kind === 'swap' ? 'swap' : kind.startsWith('bridge') ? 'bridge' : kind.startsWith('hoodlock') ? 'star' : kind === 'approve' ? 'key' : 'send'} /></span>;
}

export function Activity() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const jobs = s.jobs;
  const events = useTapeEvents();
  const live = jobs.filter((j) => IN_TRANSIT.has(j.job.state));
  const done = jobs.filter((j) => !IN_TRANSIT.has(j.job.state));
  const row = (j: (typeof jobs)[number]) => {
    const m = j.job.material;
    const failed = ['failed', 'rejected', 'dropped', 'replaced'].includes(j.job.state);
    const final = j.job.state === 'finalized' || j.job.state === 'destination_finalized';
    return (
      <button key={j.job.id} type="button" className="g-cell" onClick={() => nav.go({ name: 'job', param: j.job.id })} data-testid="activity-row">
        <JobPicture kind={j.job.kind} toks={jobTokens(m, j.display)} />
        <span className="g-cell__t">
          <b>{j.summary}</b>
          <small className="g-fresh">
            {IN_TRANSIT.has(j.job.state) ? <Pulse /> : null}
            {stateWord(j.job.state)} · {new Date(j.job.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </small>
          {/* What was reviewed, by fingerprint: survives after the calldata itself is dropped from storage. */}
          {m.calldataHash ? <small className="g-data" title="Fingerprint (keccak-256) of the transaction data you reviewed">data {m.calldataHash.slice(0, 10)}…{m.calldataHash.slice(-6)}</small> : null}
        </span>
        <span className="g-cell__end">{final ? <Icon name="check" size={16} /> : failed ? <Icon name="x" size={16} /> : null}<Icon name="chevron" size={14} className="g-chev" /></span>
      </button>
    );
  };
  return (
    <div className="x-screen" data-testid="activity">
      <ScreenHeader title="Activity" kicker={`${jobs.length} transaction${jobs.length === 1 ? '' : 's'} · this device`} />
      {s.profile.demo ? <DemoBand /> : null}
      {s.profile.demo ? <ProofTape events={events} title="History" meta="Newest first" emptyText="Nothing here yet." /> : null}
      {!s.profile.demo && !jobs.length ? (
        <Empty icon="activity" testId="activity-empty" action={<><Button size="sm" variant="ink" onClick={() => nav.go('swap')}>Swap</Button><Button size="sm" variant="outline" onClick={() => nav.go({ name: 'pay', param: 'send' })}>Send</Button></>}>
          Nothing here yet. Sends, swaps and bridges you start in Omega show up here.
        </Empty>
      ) : null}
      {!s.profile.demo && live.length ? (
        <>
          <h2 className="g-group__title">On the way</h2>
          <div className="g-group x-jobs g-scan">{live.map(row)}</div>
        </>
      ) : null}
      {!s.profile.demo && done.length ? (
        <>
          <h2 className="g-group__title">History</h2>
          <div className="g-group x-jobs">{done.map(row)}</div>
        </>
      ) : null}
      <Note>Saved in this browser only, even after a restart. Omega keeps your latest 200 finished transactions and everything still on the way. It only asks the public network about your addresses and sends your history nowhere.</Note>
    </div>
  );
}

/** Right column of the full-page workspace: what is in transit, then the proof tape. */
export function ActivityPane() {
  const { snap } = useApp();
  const s = snap!;
  const events = useTapeEvents();
  const pending = s.jobs.filter((j) => IN_TRANSIT.has(j.job.state)).length;
  return (
    <div className="x-pane">
      <Section title="On the way" aside={<span className="x-micro">{s.profile.demo ? 'demo' : pending}</span>}>
        {s.profile.demo ? (
          <p className="x-empty">Deposit 0.5000 ETH · waiting to confirm</p>
        ) : pending ? (
          <JobList only="pending" />
        ) : (
          <p className="x-empty">Nothing on the way.</p>
        )}
      </Section>
      {s.reviews.length ? (
        <Section title="Websites asking for a check" aside={<span className="x-micro">{s.reviews.length}</span>}>
          <RuledList dense>
            {s.reviews.slice(0, 4).map((r) => (
              <Row key={r.id} label={new URL(r.origin).host} value="Wants a check" data={false} />
            ))}
          </RuledList>
        </Section>
      ) : null}
      <div className="x-sec">
        <ProofTape events={events} title="History" meta="Newest first" emptyText="Nothing here yet." />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Rewards & Proof
export function Proof() {
  const { snap } = useApp();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  const hl = HOODLOCK_DEPLOYMENTS[chainId];
  const [locks] = useLive(!s.profile.demo && watch && hl ? `locks:${chainId}:${watch}` : null, () => ownedLocks(chainId, watch!));
  return (
    <div className="x-screen">
      <ScreenHeader title="HoodLock" kicker={<Maturity feature="hoodlock-read" />} />
      {s.profile.demo ? <DemoBand /> : null}
      <Section title="Your locks on HoodLock" aside={hl ? <ExtLink href={explorerAddressUrl(chainId, hl.address) ?? '#'}>HoodLock contract</ExtLink> : null}>
        {s.profile.demo ? (
          <RuledList dense>
            {DEMO.locks.map((l) => (
              <Row key={String(l.id)} label={`Lock #${l.id}`} value={`${l.amount} ${l.token}`} hint={`unlocks ${l.unlock}`} end={<Stamp kind="demo" size="sm" />} />
            ))}
          </RuledList>
        ) : !hl ? (
          <Note tone="dotted">HoodLock is not available on {getChain(chainId)?.name}.</Note>
        ) : !watch ? (
          <Note tone="dotted">Add your address to see its locks.</Note>
        ) : locks.status === 'ok' ? (
          <>
            {locks.data.locks.active.length === 0 ? (
              <p className="x-empty">No active locks for this address yet. ({locks.data.total.toString()} locks exist on HoodLock in total.)</p>
            ) : (
              <RuledList dense>
                {locks.data.locks.active.map((l) => {
                  const known = tokensFor(chainId).find((t) => t.address !== 'native' && t.address.toLowerCase() === l.token);
                  return (
                    <div key={String(l.id)}>
                      <Row label={`Lock #${l.id}`} value={<span className="x-tchip" data-testid="hl-lock-token"><TokenMark chainId={chainId} address={l.token} {...(known ? { symbol: known.symbol, name: known.name } : {})} size={20} />{known ? `${fmt(l.amount, known.decimals)} ${known.symbol}` : `${l.amount} base units`}</span>} hint={`token ${l.token.slice(0, 6)}…${l.token.slice(-4)} · unlocks ${new Date(Number(l.unlockTime) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`} />
                      <LockRowActions chainId={chainId} owner={watch as `0x${string}`} lock={l} token={{ address: l.token, symbol: known?.symbol ?? 'base units', decimals: known?.decimals ?? 0 }} />
                    </div>
                  );
                })}
              </RuledList>
            )}
            {locks.data.locks.staleIds.length ? <Note>Skipped {locks.data.locks.staleIds.length} lock(s) that now belong to someone else.</Note> : null}
            <Source provider={locks.data.provider} block={locks.data.locks.blockNumber} at={locks.data.observedAt} extra="owner checked again" />
          </>
        ) : locks.status === 'error' ? (
          <Note tone="signal">Could not read locks: {locks.error}</Note>
        ) : (
          <p className="x-loading">Loading your locks…</p>
        )}
      </Section>
      {!s.profile.demo && hl && watch ? (
        <Section title="Lock tokens on HoodLock" aside={<Maturity feature="hoodlock-actions" detail="your wallet signs" />}>
          <LockPanel chainId={chainId} owner={watch as `0x${string}`} />
        </Section>
      ) : null}
      <Section title="Get $OMEGA">
        <OmegaTokenBlock />
      </Section>
      <Section title="Weekly rewards" aside={<Maturity feature="weekly-rewards" />}>
        <p className="x-body">{OMEGA_TOKEN_TEXT.earn} Paid out every week.</p>
        <RuledList dense>
          <Row label="$OMEGA token" value={omegaToken(4663) ? 'Launched on Pons' : 'Not launched yet'} hint={omegaToken(4663) ? 'Lock it above to take part.' : OMEGA_TOKEN_TEXT.pending} data={false} />
          <Row label="Your share" value="Not estimated yet. Weekly payouts start once the reward contracts are deployed, $OMEGA has launched and the reward rules are final." data={false} />
          <Row label="Paid to you so far" value="Nothing" data={false} />
        </RuledList>
        <Note>Nothing here is a promised return.</Note>
      </Section>
      <Section title="Where the money goes" aside={<Maturity feature="transparency" />}>
        <p className="x-body">See what Omega earns and where it goes on the public proof page. {economicsState().split ? "Omega's product fees are charged, collected and split 40/50/10 on chain, and the $LOCK buyback and burn is live." : "Omega's product fees are charged and collected on chain; the 40/50/10 split starts when the $LOCK buyback is connected."}</p>
        <p className="x-body"><ExtLink href="https://omegavault.tech/proof">omegavault.tech/proof</ExtLink> · <ExtLink href="https://api.omegavault.tech/v1/revenue/summary">Public API</ExtLink></p>
      </Section>
    </div>
  );
}

const WEB_APP: string | undefined = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__.webAppUrl : undefined;

/** "Buy $OMEGA": the official address in full (copy), a look-alike warning, Omega's swap and the Pons page. */
function OmegaTokenBlock() {
  const t = omegaToken(4663);
  if (!t) return <p className="x-body" data-testid="omega-token-block">{OMEGA_TOKEN_TEXT.pending}</p>;
  const swap = WEB_APP ? new URL(`/swap?in=ETH&out=${t.address}`, WEB_APP).toString() : null;
  return (
    <div className="x-hl" data-testid="omega-token-block">
      <span className="x-micro">{OMEGA_TOKEN_TEXT.officialLabel}</span>
      <TokenChip t={{ chainId: 4663, address: t.address, symbol: t.symbol, name: t.name, trusted: true }} size={24} address="none" />
      <Address address={t.address} label={OMEGA_TOKEN_TEXT.officialLabel} full copy />
      <Note tone="signal">{OMEGA_TOKEN_TEXT.lookalike}</Note>
      <div className="x-actions x-actions--row x-actions--inline">
        {swap ? (
          <Button variant="ink" size="sm" onClick={() => void chrome.tabs.create({ url: swap })}>
            {OMEGA_TOKEN_TEXT.buy}
          </Button>
        ) : null}
        <ExtLink href={ponsTokenUrl(t.address)}>$OMEGA on Pons</ExtLink>
      </div>
      <Note tone="dotted">{OMEGA_TOKEN_TEXT.risk} You choose how to sign after the review.</Note>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Missions
const VERIFY: Record<string, 'local' | 'on-chain' | 'self-reported'> = { local_state: 'local', onchain_read: 'on-chain', user_attested: 'self-reported' };

export function Missions() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const observed = (mid: string, sid: string): boolean => {
    if (mid === 'secure-device-key') {
      if (sid === 'create-key') return s.lock !== 'no_key';
      if (sid === 'backup') return !!s.recovery.recoveryKeyHash;
      if (sid === 'verify-backup') return !!s.recovery.verifiedAt;
    }
    if (mid === 'review-approvals' && sid === 'connect') return !!s.profile.watch;
    return !!s.missions[`${mid}/${sid}`];
  };
  return (
    <div className="x-screen">
      <ScreenHeader title="Missions" kicker="Optional · a checklist to get set up" />
      {MISSIONS.map((m) => (
        <MissionList
          key={m.id}
          title={translate(m.titleKey)}
          items={m.steps.map((st) => ({
            id: st.id,
            label: translate(st.titleKey),
            done: observed(m.id, st.id),
            verification: VERIFY[st.verification],
            onOpen: () => {
              if (st.verification === 'user_attested') void send('missions.mark', { missionId: m.id, stepId: st.id });
              else if (m.id === 'secure-device-key') nav.full(st.id === 'create-key' ? 'vault' : 'recovery');
              else if (st.id === 'connect') nav.go('watch');
              else nav.go('security');
            },
          }))}
        />
      ))}
    </div>
  );
}

