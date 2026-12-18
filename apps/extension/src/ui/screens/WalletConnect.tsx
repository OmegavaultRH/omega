/**
 * WalletConnect: connect the Omega wallet to an app on another device or browser. Paste the app's link (wc:…) or a
 * screenshot of its QR code. The app's connection request and every signature then open Omega's normal approval
 * window. In builds without a WalletConnect project id the screen explains that it is coming soon.
 */
import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { Button, Field } from '@omega/design';
import { getReadableChain } from '@omega/chain';
import { parseWcUri } from '../../shared/walletconnect.ts';
import { useApp } from '../lib/state.tsx';
import { ClientError, send } from '../lib/client.ts';
import type { WcSessionView } from '../lib/types.ts';
import { Maturity, Note, ScreenHeader, Section, useNav } from '../parts.tsx';
import { Done, Group, Icon, short } from '../kit.tsx';

const s_ = (type: string, payload: Record<string, unknown> = {}) => send(type as never, payload as never);

type Detector = { detect(src: ImageBitmapSource): Promise<{ rawValue: string }[]> };
/** Reads a QR code from an image with the browser's built-in detector (no library, nothing leaves the device). */
async function readQr(blob: Blob): Promise<string> {
  const BD = (globalThis as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
  if (!BD) throw new Error("This browser can't read QR images. Copy the link from the app instead (look for “Copy link” under the QR code).");
  const bmp = await createImageBitmap(blob);
  try {
    const codes = await new BD({ formats: ['qr_code'] }).detect(bmp);
    const wc = codes.map((c) => c.rawValue).find((v) => v.startsWith('wc:'));
    if (!wc) throw new Error(codes.length ? 'That QR code is not a WalletConnect code.' : 'No QR code found in that image. Try a sharper screenshot.');
    return wc;
  } finally {
    bmp.close();
  }
}

export function verifyLabel(v: string): { text: string; tone: 'good' | 'bad' | 'plain' } {
  if (v === 'valid') return { text: 'Verified domain', tone: 'good' };
  if (v === 'scam') return { text: 'Known scam', tone: 'bad' };
  if (v === 'invalid') return { text: 'Domain mismatch', tone: 'bad' };
  return { text: 'Not verified', tone: 'plain' };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url || 'unknown site';
  }
}

/** A monogram instead of the app's icon: loading a remote icon would tell the app's server when you look at it. */
export function AppMark({ name, size = 36 }: { name: string; size?: number }) {
  const ch = (name.trim()[0] ?? '?').toUpperCase();
  return (
    <span className="x-appmark" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }} aria-hidden="true">
      {ch}
    </span>
  );
}

export function WalletConnect() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const wc = s.walletConnect ?? { available: false, sessions: [] };
  const [uri, setUri] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<number | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const pending = (s.walletRequests ?? []).filter((r) => r.via === 'walletconnect');
  const sessionsBefore = useRef(wc.sessions.length);

  // Once the app's request arrives (or a session appears), the waiting state is done.
  useEffect(() => {
    if (waiting && (pending.length || wc.sessions.length > sessionsBefore.current)) setWaiting(null);
  }, [waiting, pending.length, wc.sessions.length]);
  useEffect(() => {
    if (!waiting) return;
    const t = window.setTimeout(() => setWaiting(null), 60_000);
    return () => window.clearTimeout(t);
  }, [waiting]);

  let check: string | null = null;
  if (uri.trim()) {
    try {
      parseWcUri(uri);
    } catch (e) {
      check = (e as Error).message;
    }
  }

  const pair = async (link = uri) => {
    setBusy(true);
    setErr(null);
    try {
      sessionsBefore.current = wc.sessions.length;
      await s_('wc.pair', { uri: link.trim() });
      setUri('');
      setWaiting(Date.now());
    } catch (e) {
      setErr(e instanceof ClientError ? e.message.replace(/^./, (c) => c.toUpperCase()) : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const fromImage = async (blob: Blob) => {
    setErr(null);
    try {
      const link = await readQr(blob);
      setUri(link);
      await pair(link);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const onPaste = (e: ClipboardEvent) => {
    const img = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'))?.getAsFile();
    if (img) {
      e.preventDefault();
      void fromImage(img);
    }
  };

  const header = <ScreenHeader title="WalletConnect" kicker={<Maturity level={wc.available ? 'live' : 'design'} />} />;
  const hero = (
    <div className="g-card x-wc-hero">
      <span className="x-wc-hero__ic"><Icon name="link" /></span>
      <div>
        <b className="g-h2">Use Omega with any app</b>
        <p className="g-sub">Connect to apps on your phone, another browser or a desktop app. They ask; you check and approve everything here.</p>
      </div>
    </div>
  );

  if (!wc.available) {
    return (
      <div className="x-screen" data-testid="wc">
        {header}
        {hero}
        <Section title="Coming soon">
          <div className="g-group x-wc-soon" data-testid="wc-soon">
            <p>WalletConnect isn't switched on in this version of Omega yet. When it is, you'll paste an app's WalletConnect link or QR code here, and its requests will open the same review you use for websites.</p>
            <p>Today, websites in this browser can connect to your Omega wallet directly.</p>
          </div>
          <div className="x-actions">
            <Button variant="outline" onClick={() => nav.go('sites')}>Connected websites</Button>
          </div>
        </Section>
      </div>
    );
  }

  if (!s.wallet) {
    return (
      <div className="x-screen" data-testid="wc">
        {header}
        {hero}
        <Note>WalletConnect connects apps to your Omega wallet. Create or import a wallet first.</Note>
        <div className="x-actions">
          <Button variant="ink" onClick={() => nav.go('wallet')}>Set up the wallet</Button>
        </div>
      </div>
    );
  }

  const sessionsSec = (
      <Section title="Connected apps" aside={wc.sessions.length ? <span className="x-badge-n x-count">{wc.sessions.length}</span> : undefined}>
        {wc.sessions.length === 0 ? (
          <div className="x-empty x-wc-empty" data-testid="wc-empty">
            <Icon name="link" size={20} />
            <span>No apps connected yet.</span>
          </div>
        ) : (
          <Group testId="wc-sessions">
            {wc.sessions.map((x) => <SessionRow key={x.topic} session={x} />)}
          </Group>
        )}
        <p className="x-fine">Omega shows a letter instead of each app's icon, so the app's server can't see when you open this list. Sessions end after 7 days or when you disconnect.</p>
      </Section>
  );
  const connectSec = (
      <Section title="Connect an app">
        {waiting ? (
          <div className="g-card x-wc-wait" role="status" data-testid="wc-waiting">
            <span className="x-wc-pulse" aria-hidden="true" />
            <div>
              <b>Linked. Waiting for the app…</b>
              <p className="x-fine" style={{ marginTop: 2 }}>Its connection request opens in a new Omega window. Nothing connects until you choose an account there.</p>
            </div>
          </div>
        ) : (
          <>
            <Field label="WalletConnect link" hint="In the app, choose WalletConnect, then “Copy link”. You can also paste a screenshot of its QR code.">
              {(p) => (
                <textarea
                  {...p}
                  className="om-input om-data x-wc-input"
                  rows={3}
                  value={uri}
                  onChange={(e) => (setUri(e.target.value), setErr(null))}
                  onPaste={onPaste}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="wc:…@2?relay-protocol=irn&symKey=…"
                  data-testid="wc-uri"
                />
              )}
            </Field>
            {check ? <Note tone="signal">{check}</Note> : null}
            {err ? <Note tone="signal">{err}</Note> : null}
            {s.wallet.locked ? <p className="x-fine">Your wallet is locked. You can link now; you'll unlock it to approve.</p> : null}
            <div className="x-actions">
              <Button variant="ink" arrow busy={busy} disabled={!uri.trim() || !!check || busy} onClick={() => void pair()} data-testid="wc-connect">
                Connect
              </Button>
              <div className="x-wc-alt">
                <button type="button" className="om-linkbtn x-wc-qr" onClick={() => file.current?.click()} data-testid="wc-qr">
                  <Icon name="qr" size={16} /> Read a QR code from an image
                </button>
              </div>
              <input ref={file} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void fromImage(f); }} />
            </div>
          </>
        )}
        {wc.problem && !waiting && Date.now() - wc.problem.at < 10 * 60_000 ? <Note tone="signal">The last app couldn't connect: {wc.problem.message}</Note> : null}
      </Section>
  );

  return (
    <div className="x-screen" data-testid="wc">
      {header}
      {wc.sessions.length ? null : hero}
      {pending.length ? (
        <button type="button" className="g-card g-card--warn g-alert" onClick={() => nav.full({ name: 'approve', param: pending[0]!.id })} data-testid="wc-pending">
          <span className="g-alert__ic">!</span>
          <span><b>{pending[0]!.app ?? 'An app'} is waiting for you</b><small>{pending.length === 1 ? 'Open the request to check and answer it.' : `${pending.length} requests to check.`}</small></span>
          <Icon name="chevron" size={14} className="g-chev" />
        </button>
      ) : null}
      {wc.sessions.length ? <>{sessionsSec}{connectSec}</> : <>{connectSec}{sessionsSec}</>}
    </div>
  );
}

function SessionRow({ session: x }: { session: WcSessionView }) {
  const [busy, setBusy] = useState(false);
  const v = verifyLabel(x.verify);
  const chains = x.chains.map((c) => getReadableChain(c)?.name ?? `chain ${c}`).join(', ');
  return (
    <div className="g-cell x-wc-row" data-testid="wc-session">
      <AppMark name={x.peer.name} />
      <span className="g-cell__t">
        <b>{x.peer.name}</b>
        <small>
          {hostOf(x.peer.url)} · <span className={`x-wc-v x-wc-v--${v.tone}`}>{v.text}</span>
        </small>
        <small>Sees {x.accounts.map((a) => short(a)).join(', ')} · {chains}</small>
      </span>
      <span className="g-cell__end">
        <Button variant="quiet" size="sm" busy={busy} onClick={() => { setBusy(true); void s_('wc.disconnect', { topic: x.topic }).finally(() => setBusy(false)); }} aria-label={`Disconnect ${x.peer.name}`} data-testid="wc-disconnect">
          Disconnect
        </Button>
      </span>
    </div>
  );
}

/** Shown in the approval window for WalletConnect requests: what the app claims and what Verify says. */
export function WcOrigin({ via, origin }: { via: { peer: { name: string; url: string; description: string }; verify: string }; origin: string }) {
  const v = verifyLabel(via.verify);
  return (
    <div className={`g-card ${v.tone === 'bad' ? 'g-card--warn' : ''} x-wc-origin`} data-testid="wc-origin">
      <div className="x-wc-origin__h">
        <AppMark name={via.peer.name} size={40} />
        <div>
          <b>{via.peer.name}</b>
          <small>via WalletConnect</small>
        </div>
        <span className={`x-wc-v x-wc-v--${v.tone} x-wc-v--pill`}>{v.text}</span>
      </div>
      <p className="x-origin" style={{ margin: '10px 0 4px' }}>{origin.startsWith('walletconnect:') ? via.peer.url || 'No website given' : origin}</p>
      <p className="x-fine" style={{ marginTop: 0 }}>
        {via.verify === 'valid'
          ? 'WalletConnect Verify confirmed this request came from that website.'
          : 'The name and website are what the app says about itself.'}
      </p>
    </div>
  );
}
