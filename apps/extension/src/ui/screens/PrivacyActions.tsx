/**
 * Privacy → Receive, Send privately, Incoming stealth payments. Popup: compact (receive + entry points); side panel
 * and dashboard: the full forms. The private address (stealth keys) is set up with the Omega wallet here
 * (`wallet.stealthKeys`: only the scanning half reaches this page); receive codes are paid from the private balance
 * (PrivacyPool.tsx).
 */
import { useState } from 'react';
import { AmountInput, Button, Field, QR, Row, RuledList } from '@omega/design';
import { finalizedCutoff, scanAnnouncementLogs, stealthDeployment, readStealthMetaAddress, getChain, type Announcement } from '@omega/chain';
import { formatStealthMetaAddressUri, scanAnnouncements, wipe } from '@omega/crypto';
import { PRIVACY_ADDON_LIVE, type Job } from '@omega/domain';
import { formatEther, getAddress, type Hex } from 'viem';
import { registerTx, type StealthViewerRecord } from '@omega/privacy';
import { useApp, useLive, shortErr } from '../lib/state.tsx';
import { rc } from '../lib/chain.ts';
import { newId, send } from '../lib/client.ts';
import { encodeRouteText, parsePrivateDestination, parseScanKey, prepareStealthSend, stealthJobs } from '../lib/privacy.ts';
import { Maturity, Note, Section, fmt, useNav } from '../parts.tsx';
import { deriveViewer, knownViewer, viewerKeys } from '../privacy/stealth.ts';
import { registerJob } from '../privacy/jobs.ts';
import { sendPrefill } from '../privacy/prefill.ts';
import { TokenMark } from '../tokens.tsx';

/** The selected account when it is one of the Omega wallet's own (it can sign here). */
function useOwnAccount(): `0x${string}` | null {
  const { snap } = useApp();
  const watch = snap!.profile.watch?.address;
  const own = snap!.wallet?.accounts.find((a) => !!watch && a.address.toLowerCase() === watch.toLowerCase());
  return own ? getAddress(own.address) : null;
}

/** Open the privacy pool's Send with `code` filled in (full page from the popup). */
function payFromPrivateBalance(nav: ReturnType<typeof useNav>, code: string) {
  // The popup's memory is gone once the full page opens, so the code rides along in the route (base64url).
  if (nav.surface === 'popup') return nav.full({ name: 'privacy', param: encodeRouteText(code) });
  sendPrefill.set(code);
  nav.go('privacy');
}

function copy(text: string) {
  void navigator.clipboard.writeText(text).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------------- Receive
export function PrivacyReceive({ compact }: { compact: boolean }) {
  const { snap } = useApp();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  const supported = !!stealthDeployment(chainId);
  const nav = useNav();
  const account = useOwnAccount();
  const [meta] = useLive(watch && supported ? `stealthMeta:${chainId}:${watch}` : null, async () => ({ meta: await readStealthMetaAddress(rc(chainId), getAddress(watch!)) }));
  const [local, setLocal] = useState<StealthViewerRecord | null>(() => (account ? knownViewer(account) : null));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const registered = meta.status === 'ok' && meta.data.meta ? meta.data.meta : null;
  const uri = registered ? formatStealthMetaAddressUri(registered, 'eth') : local && local.account.toLowerCase() === watch?.toLowerCase() ? formatStealthMetaAddressUri(local.metaAddress as Hex, 'eth') : null;
  const setup = async () => {
    if (!account) return;
    setBusy(true);
    setErr(null);
    try {
      setLocal(await deriveViewer(account));
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  const publish = async () => {
    if (!account || !local) return;
    const tx = registerTx(chainId, local.metaAddress as Hex);
    if (!tx) return setErr(`No checked ERC-6538 registry on chain ${chainId}.`);
    setBusy(true);
    setErr(null);
    try {
      const r = await send<{ job: Job }>('jobs.create', registerJob(chainId, account, { to: getAddress(tx.to), data: tx.data }));
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Receive privately">
      <RuledList dense>
        <Row
          label="Your private address"
          hint="Technical name: stealth meta-address (st:eth:…)"
          value={!watch ? 'Add your address first' : !supported ? `Not available on this network (no checked ERC-6538 registry on chain ${chainId})` : meta.status === 'loading' ? 'Loading…' : meta.status === 'error' ? `Could not read: ${shortErr(meta.error)}` : uri ? `${uri.slice(0, 22)}…${uri.slice(-6)}${registered ? '' : ' (not published)'}` : 'Not set up for this account'}
          data={!!uri}
          unknown={!uri}
        />
      </RuledList>
      {uri ? (
        <div className="x-pstack" data-testid="x-meta">
          {!compact ? <QR value={uri} caption="Your private address · same on every network" size={168} /> : null}
          <div className="x-actions">
            <Button size="sm" variant="outline" onClick={() => copy(uri)}>
              Copy private address
            </Button>
          </div>
          {registered ? (
            <Note tone="dotted">Anyone can see this private address belongs to your account. But each payment to it lands at a brand-new address that only you can connect to you.</Note>
          ) : (
            <>
              <Note tone="dotted">Share it with the payer. Publishing it in the ERC-6538 registry is optional and public: then anyone can look it up from your account.</Note>
              <div className="x-actions">
                <Button size="sm" variant="outline" busy={busy} onClick={() => void publish()} data-testid="x-publish-meta">
                  Publish it (optional)
                </Button>
              </div>
            </>
          )}
        </div>
      ) : watch && supported && meta.status === 'ok' ? (
        account ? (
          <>
            <Note tone="dotted">Your Omega wallet signs a fixed Omega message to make your private-address keys on this device. It moves no money and costs nothing. Only the keys that find payments are kept; the key that moves them is made again when needed.</Note>
            <div className="x-actions">
              <Button size="sm" variant="outline" busy={busy} onClick={() => void setup()} data-testid="x-setup-meta">
                Set up a private address
              </Button>
            </div>
          </>
        ) : (
          <Note tone="dotted">To set up a private address, select an account of your Omega wallet (it signs here).</Note>
        )
      ) : null}
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-rc-soon" data-testid="x-rc-soon">
        <div className="x-rc-soon__h">
          <b>Receive codes</b>
          <Maturity feature="private-sends" />
        </div>
        {PRIVACY_ADDON_LIVE ? (
          <>
            <p>A receive code lets someone pay you from an Omega privacy pool without seeing your account. Make one in Private balance → Receive.</p>
            <div className="x-actions">
              <Button size="sm" variant="outline" onClick={() => (nav.surface === 'popup' ? nav.full('privacy') : nav.go('privacy'))} data-testid="x-rc-open">
                Make a receive code
              </Button>
            </div>
          </>
        ) : (
          <>
            <p>A receive code will let someone pay you from the Omega privacy pool without seeing your account. The pool isn't open yet, so receive codes can't be made or paid yet.</p>
            <p>To be paid privately today, share your private address{uri ? ' above' : ''}.</p>
          </>
        )}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- Send privately
export function PrivacySend() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<Job[] | null>(null);
  const dest = to.trim() ? parsePrivateDestination(to, chainId) : null;
  const stealth = dest && (dest.kind === 'stealth_meta' || dest.kind === 'registrant');
  const prepare = async () => {
    if (!dest || dest.kind === 'invalid' || dest.problems.length) return;
    setErr(null);
    if (dest.kind === 'receive_code') return payFromPrivateBalance(nav, dest.code);
    if (!watch || !raw) return;
    setBusy(true);
    try {
      const p = await prepareStealthSend(rc(chainId), dest.kind === 'stealth_meta' ? { metaAddress: dest.metaAddress } : { registrant: dest.account }, raw);
      const jobs: Job[] = [];
      for (const j of stealthJobs(watch, p, raw, fmt(raw, 18, 8), newId, (x) => fmt(x, 18, 8))) {
        const r = await send<{ job: Job }>('jobs.create', j);
        if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
        jobs.push(r.job);
      }
      setMade(jobs);
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Send privately">
      <Field label="To" hint="Paste a receive code (omega-rc2:…), a private address (st:eth:0x…) or an account address.">
        {(p) => <textarea {...p} className="om-input om-data" rows={3} value={to} onChange={(e) => (setTo(e.target.value), setMade(null))} spellCheck={false} data-testid="x-ps-to" />}
      </Field>
      {dest ? (
        dest.kind === 'invalid' ? (
          <Note tone="signal">{dest.error}</Note>
        ) : (
          <RuledList dense>
            <Row label="Kind" value={dest.kind === 'receive_code' ? 'Receive code · new note in a pool' : dest.kind === 'stealth_meta' ? 'Private address · a one-time address is made for this payment' : 'Account · we look up its private address'} data={false} />
            {dest.kind === 'receive_code' ? <Row label="Pool" value={`${dest.rc.pool.slice(0, 10)}…${dest.rc.pool.slice(-6)} · chain ${dest.rc.chainId}`} /> : null}
            {dest.problems.map((x) => (
              <Row key={x} label="Problem" value={x} data={false} unknown />
            ))}
          </RuledList>
        )
      ) : null}
      {stealth ? <AmountInput value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); }} decimals={18} symbol="ETH" symbolIcon={<TokenMark chainId={chainId} address="native" symbol="ETH" name="Ether" size={22} />} isNativeGasAsset /> : null}
      {stealth ? <Note tone="dotted">Everyone can see: your account, the amount, and a public note so the receiver can find it. Nobody can see: who the one-time address belongs to. You check each transaction here and sign it with your Omega wallet.</Note> : null}
      {dest?.kind === 'receive_code' ? <Note tone="dotted">Receive codes are paid from your private balance in an Omega privacy pool{PRIVACY_ADDON_LIVE ? '' : ', which is coming soon'}, with a proof made on this device. We open Private balance → Send with the code filled in.</Note> : null}
      {err ? <Note tone="signal">{err}</Note> : null}
      {made ? (
        <div className="x-pstack" data-testid="x-ps-jobs">
          <Note>Check and sign them in this order. The receiver can only find the payment after step 2.</Note>
          <RuledList dense>
            {made.map((j, i) => (
              <Row key={j.id} label={`${i + 1} of 2`} value={i === 0 ? 'Send to the one-time address' : 'Tell the receiver (public note, ERC-5564)'} data={false} end={<Button size="sm" variant="outline" onClick={() => nav.go({ name: 'job', param: j.id })}>Review</Button>} />
            ))}
          </RuledList>
        </div>
      ) : (
        <div className="x-actions">
          <Button variant="ink" arrow busy={busy} disabled={!dest || dest.kind === 'invalid' || dest.problems.length > 0 || (!!stealth && (!watch || !raw)) || s.profile.demo} onClick={() => void prepare()} data-testid="x-ps-go">
            {dest?.kind === 'receive_code' ? 'Pay from my private balance' : 'Review private send'}
          </Button>
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- Incoming
const WINDOW = 250_000n;

export function PrivacyIncoming() {
  const { snap } = useApp();
  const chainId = snap!.profile.chainId;
  const supported = !!stealthDeployment(chainId);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<{ payments: (Announcement & { balance: bigint | null })[]; from: bigint; to: bigint; total: number; complete: boolean } | null>(null);
  const account = useOwnAccount();
  const scan = async (fromWallet = false) => {
    setErr(null);
    let viewer: ReturnType<typeof parseScanKey> | null = null;
    try {
      if (fromWallet && account) {
        setBusy(true);
        viewer = viewerKeys(knownViewer(account) ?? (await deriveViewer(account)));
      } else viewer = parseScanKey(key);
    } catch (e) {
      setBusy(false);
      return setErr(shortErr(e));
    }
    setBusy(true);
    try {
      const c = rc(chainId);
      const cut = await finalizedCutoff(c);
      const fromBlock = cut.block > WINDOW ? cut.block - WINDOW : 0n;
      const r = await scanAnnouncementLogs(c, { fromBlock });
      const mine = scanAnnouncements(r.announcements, viewer);
      const payments = await Promise.all(mine.matches.slice(0, 25).map(async (a) => ({ ...a, balance: await c.client.getBalance({ address: a.stealthAddress }).catch(() => null) })));
      setRes({ payments, from: r.scannedFrom, to: r.scannedTo, total: r.announcements.length, complete: r.complete });
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      if (viewer) wipe(viewer.viewingKey);
      setBusy(false);
    }
  };
  return (
    <Section title="Check for private payments to you" aside={supported ? <Maturity feature="stealth-addresses" /> : <Maturity level="design" detail="not on this network" />}>
      {!supported ? (
        <Note tone="dotted">Not available on this network (no checked ERC-5564 announcer on chain {chainId}).</Note>
      ) : (
        <>
          {account ? (
            <div className="x-actions">
              <Button variant="ink" busy={busy} disabled={busy} onClick={() => void scan(true)} data-testid="x-scan-wallet">
                Check with my Omega wallet
              </Button>
            </div>
          ) : null}
          <Field label={account ? 'Or paste a scanning key' : 'Scanning key'} hint="A scanning key (omega-sk1:…) from the Omega website, for an account that is not in this wallet. It can only find payments, never spend them. It is kept in memory only and never saved.">
            {(p) => <input {...p} type="password" className="om-input om-data" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder="omega-sk1:…" data-testid="x-sk" />}
          </Field>
          <div className="x-actions">
            <Button variant="outline" busy={busy} disabled={!key || busy} onClick={() => void scan(false)} data-testid="x-scan">
              Check the last {WINDOW.toLocaleString('en-US')} blocks
            </Button>
            {key ? (
              <Button variant="quiet" size="sm" onClick={() => (setKey(''), setRes(null))}>
                Forget key
              </Button>
            ) : null}
          </div>
          {err ? <Note tone="signal">{err}</Note> : null}
          {res ? (
            <div className="x-pstack" data-testid="x-scan-result">
              <p className="x-micro" role="status">
                Blocks {res.from.toString()}–{res.to.toString()} (confirmed only) · {res.total} announcements checked here · {res.payments.length} for you{res.complete ? '' : ' · not complete'} · {getChain(chainId)?.name}
              </p>
              {res.payments.length ? (
                <RuledList dense>
                  {res.payments.map((p) => (
                    <Row key={`${p.transactionHash}${p.logIndex}`} label={`Block ${p.blockNumber}`} value={`${p.stealthAddress.slice(0, 10)}…${p.stealthAddress.slice(-6)} · ${p.balance === null ? '?' : formatEther(p.balance)} ETH`} />
                  ))}
                </RuledList>
              ) : (
                <p className="x-empty">No payments for you in these blocks.</p>
              )}
              <Note tone="dotted">To move a payment you need a little ETH for the network fee. If you send that fee from your main account, people can connect the two. Use a relayer (a service that pays the fee for you) or top it up from the privacy pool. The Omega website explains how.</Note>
            </div>
          ) : null}
        </>
      )}
    </Section>
  );
}
