import { Unreadable, snapUnreadable } from './Unreadable.tsx';
import { useEffect, useMemo, useState } from 'react';
import { Button, Field, QR, Receipt, Row, RuledList, Stamp } from '@omega/design';
import { CHAINS } from '@omega/chain';
import { createRecoveryKit, PairingError, parsePairingOffer, RECOVERY_LOSS_WARNING, verifyRecoveryKit } from '@omega/crypto';
import { useApp, useNow } from '../lib/state.tsx';
import { ClientError, send } from '../lib/client.ts';
import { Maturity, Note, ScreenHeader, Section, age, useNav } from '../parts.tsx';
import { copyText } from '../kit.tsx';

const WIPE_TEXT = 'ERASE THIS DEVICE KEY';

function Pass({ label, value, onChange, hint, error, autoFocus }: { label: string; value: string; onChange: (v: string) => void; hint?: string; error?: string; autoFocus?: boolean }) {
  return (
    <Field label={label} {...(hint ? { hint } : {})} {...(error ? { error } : {})}>
      {(p) => <input {...p} type="password" className="om-input" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" spellCheck={false} autoFocus={autoFocus} />}
    </Field>
  );
}

export function VaultSetup() {
  const { snap } = useApp();
  const s = snap!;
  const now = useNow(1000, s.lock === 'unlocked');
  const [label, setLabel] = useState('This browser');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);
  const [wipeStep, setWipeStep] = useState<0 | 1 | 2>(0);
  const [ack, setAck] = useState(false);
  const [typed, setTyped] = useState('');
  const [weak, setWeak] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      setP1('');
      setP2('');
    } catch (e) {
      if (e instanceof ClientError && e.code === 'weak_kdf') setWeak(true);
      else setErr(e instanceof ClientError && e.code === 'bad_passphrase' ? 'Wrong passphrase.' : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const left = s.lockExpiresAt ? Math.max(0, Math.round((s.lockExpiresAt - now) / 1000)) : 0;

  return (
    <div className="x-screen x-screen--wide">
      <ScreenHeader title="Device key" kicker="Post-quantum key for the Omega Vault" />
      <p className="x-lede">
        A device key is a key that lives only in this browser, locked with your passphrase. It approves moves from your Omega Vault; your normal wallet key can't. It never leaves this browser.
      </p>
      <details className="x-perm">
        <summary>
          <span className="x-micro">Details</span> What kind of key is it?
        </summary>
        <p className="x-fine">A post-quantum signing key (ML-DSA-65), encrypted with Argon2id 64 MiB and XChaCha20-Poly1305 (OMGK v1).</p>
      </details>
      {snapUnreadable(s, 'vault') ? <Unreadable what="vault" /> : null}
      {s.lock === 'no_key' && !snapUnreadable(s, 'vault') ? (
        <Receipt title="Create a device key">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => send('vault.create', { passphrase: p1, label: label.trim() || 'This browser' }));
            }}
          >
            <Field label="Label" hint="A name for this device, so you can recognise it later.">
              {(p) => <input {...p} className="om-input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} />}
            </Field>
            <Pass label="Passphrase" value={p1} onChange={setP1} hint="At least 10 characters. If you forget it, Omega can't get it back." {...(p1 && p1.length < 10 ? { error: 'Too short' } : {})} />
            <Pass label="Repeat passphrase" value={p2} onChange={setP2} {...(p2 && p2 !== p1 ? { error: 'Does not match' } : {})} />
            <RuledList dense>
              <Row label="Where it's saved" value="In this browser, always encrypted" data={false} />
              <Row label="Good to know" value="It is not a hardware security chip. A virus on this computer could read it while it is unlocked." data={false} />
            </RuledList>
            <div className="x-actions">
              <Button variant="ink" type="submit" disabled={busy || p1.length < 10 || p1 !== p2} busy={busy}>
                Create device key
              </Button>
              <p className="x-fine">Nothing is signed and nothing is sent anywhere.</p>
            </div>
          </form>
        </Receipt>
      ) : (
        <Receipt title={s.vault?.label ?? 'Device key'} >
          <RuledList dense>
            <Row label="Status" value={s.lock === 'unlocked' ? `Unlocked · locks again in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Locked'} data={false} />
            <Row label="Key fingerprint" value={`${s.vault?.keyHash.slice(0, 18)}…${s.vault?.keyHash.slice(-8)}`} />
            <Row label="Created" value={s.vault ? new Date(s.vault.createdAt).toLocaleString() : 'n/a'} />
            <Row label="Encryption" value={s.vault?.kdf ?? 'n/a'} />
            <Row label="Omega Vault" value={<Maturity feature="pq-vault" />} data={false} />
          </RuledList>
          {s.lock === 'locked' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => send('vault.unlock', { passphrase: p1 }));
              }}
            >
              <Pass label="Passphrase" value={p1} onChange={setP1} autoFocus />
              {weak ? (
                <Note tone="signal">
                  This key was locked with older, weaker settings, so Omega won't open it as it is. Re-locking keeps the same key and passphrase but uses stronger settings (Argon2id 64 MiB). It happens on this device only.
                </Note>
              ) : null}
              <div className="x-actions x-actions--row">
                {weak ? (
                  <Button
                    variant="ink"
                    disabled={busy || !p1}
                    busy={busy}
                    onClick={() =>
                      void run(async () => {
                        await send('vault.reencrypt', { passphrase: p1 });
                        setWeak(false);
                        await send('vault.unlock', { passphrase: p1 });
                      })
                    }
                  >
                    Re-encrypt and unlock
                  </Button>
                ) : (
                  <Button variant="ink" type="submit" disabled={busy || !p1} busy={busy}>
                    Unlock
                  </Button>
                )}
              </div>
            </form>
          ) : (
            <div className="x-actions x-actions--row">
              <Button variant="ink" onClick={() => void send('vault.lock')}>
                Lock now
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const r = await send<{ ok: boolean }>('vault.selfTest');
                    setTest(r.ok ? 'Signed a random value locally and verified it. Your key works. Nothing was sent.' : 'Self-test failed. Your key did not work.');
                  })
                }
              >
                Self-test
              </Button>
            </div>
          )}
          {test ? <Note>{test}</Note> : null}
        </Receipt>
      )}
      {err ? <Note tone="signal">{err}</Note> : null}

      {s.lock !== 'no_key' ? (
        <Section title="Remove from this browser">
          {wipeStep === 0 ? (
            <Button variant="quiet" onClick={() => setWipeStep(1)}>
              Erase device key…
            </Button>
          ) : (
            <Receipt title="Before erasing: this can't be undone" risk>
              <p className="x-body">{RECOVERY_LOSS_WARNING}</p>
              <RuledList dense>
                <Row label="Backup (recovery kit)" value={s.recovery.verifiedAt ? `Checked ${age(s.recovery.verifiedAt)}` : s.recovery.recoveryKeyHash ? 'Saved but NOT checked' : 'NOT saved'} data={false} />
              </RuledList>
              <label className="x-check">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand this key cannot be recovered from Omega.
              </label>
              {ack ? (
                <Field label={`Type ${WIPE_TEXT}`}>
                  {(p) => <input {...p} className="om-input om-data" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />}
                </Field>
              ) : null}
              <div className="x-actions x-actions--row">
                <Button variant="outline" onClick={() => { setWipeStep(0); setAck(false); setTyped(''); }}>
                  Keep key
                </Button>
                <Button variant="ink" disabled={!ack || typed !== WIPE_TEXT} onClick={() => void run(() => send('vault.wipe', { confirmText: typed, backupAcknowledged: true }))}>
                  Erase
                </Button>
              </div>
            </Receipt>
          )}
        </Section>
      ) : null}
    </div>
  );
}

export function Recovery() {
  const { snap } = useApp();
  const s = snap!;
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const [file, setFile] = useState<Uint8Array | null>(null);
  const [vp, setVp] = useState('');
  const [result, setResult] = useState<string | null>(null);

  const create = () => {
    setBusy('Deriving the key (Argon2id, 256 MiB). This takes a few seconds…');
    setErr(null);
    // Let the busy state paint before the synchronous KDF runs.
    window.setTimeout(async () => {
      try {
        const kit = createRecoveryKit({ passphrase: p1, chainId: s.profile.chainId });
        const blob = new Blob([kit.container as BlobPart], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `omega-recovery-kit-${kit.recoveryKeyHash.slice(2, 10)}.omgk`;
        a.click();
        URL.revokeObjectURL(url);
        await send('recovery.recordKit', { recoveryKeyHash: kit.recoveryKeyHash });
        setMade(kit.recoveryKeyHash);
        kit.container.fill(0);
        setP1('');
        setP2('');
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy(null);
      }
    }, 30);
  };
  const verify = () => {
    if (!file || !s.recovery.recoveryKeyHash) return;
    setBusy('Opening the kit in memory…');
    window.setTimeout(async () => {
      try {
        const r = verifyRecoveryKit(file, vp, s.recovery.recoveryKeyHash as `0x${string}`);
        await send('recovery.recordVerified', { result: r.ok ? 'match' : 'mismatch' });
        setResult(r.ok ? 'Match. This kit and passphrase restore the recovery key recorded on this device.' : `No match: ${r.reason.replace(/_/g, ' ')}.`);
        file.fill(0);
        setFile(null);
        setVp('');
      } finally {
        setBusy(null);
      }
    }, 30);
  };

  return (
    <div className="x-screen x-screen--wide">
      <ScreenHeader title="Recovery kit" kicker="A file that can restore your device key" />
      <p className="x-lede">Your backup is a spare key for when you lose every device. It is saved as a locked file that you keep somewhere safe, away from this computer. Omega only keeps its fingerprint, never the key.</p>
      <Note tone="signal">{RECOVERY_LOSS_WARNING}</Note>
      <Receipt title="1 · Create" stamp={s.recovery.recoveryKeyHash ? <Stamp kind="final" size="sm" detail="CREATED" /> : <Stamp kind="unknown" size="sm" detail="NONE" />}>
        <Pass label="Kit passphrase" value={p1} onChange={setP1} hint="At least 16 characters. Write it down and keep it apart from the file." {...(p1 && p1.length < 16 ? { error: 'Too short' } : {})} />
        <Pass label="Repeat" value={p2} onChange={setP2} {...(p2 && p2 !== p1 ? { error: 'Does not match' } : {})} />
        <div className="x-actions">
          <Button variant={s.recovery.recoveryKeyHash ? 'outline' : 'ink'} disabled={!!busy || p1.length < 16 || p1 !== p2} busy={!!busy} onClick={create}>
            {s.recovery.recoveryKeyHash ? 'Create a new kit' : 'Create and save kit'}
          </Button>
        </div>
        {made ? <Note>Saved omega-recovery-kit-{made.slice(2, 10)}.omgk to your downloads. Now move it off this computer.</Note> : null}
      </Receipt>
      <Receipt title="2 · Check that it works" stamp={s.recovery.verifiedAt ? <Stamp kind="final" size="sm" detail="VERIFIED" /> : <Stamp kind="unknown" size="sm" detail="NOT VERIFIED" />}>
        <p className="x-body">Pick the file and type its passphrase. We open it in memory, check it matches, then wipe it. Nothing is sent and nothing is signed.</p>
        <Field label="Kit file">
          {(p) => <input {...p} type="file" accept=".omgk,application/octet-stream" className="om-input" onChange={async (e) => setFile(e.target.files?.[0] ? new Uint8Array(await e.target.files[0].arrayBuffer()) : null)} />}
        </Field>
        <Pass label="Kit passphrase" value={vp} onChange={setVp} />
        <div className="x-actions">
          <Button variant="outline" disabled={!!busy || !file || !vp || !s.recovery.recoveryKeyHash} onClick={verify}>
            Verify kit
          </Button>
        </div>
        {result ? <Note tone={result.startsWith('Match') ? 'plain' : 'signal'}>{result}</Note> : null}
        <Note tone="dotted">This checks the kit against the fingerprint saved when you made it.</Note>
      </Receipt>
      {busy ? <p className="x-loading" role="status">{busy}</p> : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </div>
  );
}

/** Chains a linking code may name here; the worker checks again (31337 only in dev builds). */
const pairChains = (flavour: string) => (flavour === 'dev' ? [4663, 31337] : [4663]);

const PAIR_PARSE_TEXT: Record<string, string> = {
  format: "That isn't a linking code. On your other device, copy the whole code (it starts with omega-pair:).",
  version: 'This code comes from a different Omega version. Update Omega on both devices.',
  unsupported_chain: "This code is for a network this extension can't use.",
  expired: 'This code has run out of time. Make a new one on your other device.',
  too_far_future: "This code's time looks wrong. Check the clock on both devices, then make a new code.",
};

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

interface PairAnswerView {
  sas: string;
  fingerprint: string;
  keyHash: string;
  frames: string[];
  text: string;
  vault: string;
  chainId: number;
  expiry: number;
}

/**
 * QR pairing, this browser as the NEW device (docs/key-lifecycle.md §5): the vault device (usually the website)
 * shows a linking code; this screen answers it with the device key that already lives here. Nothing is signed on
 * chain here: the other device compares the code and approves.
 */
export function Pair() {
  const { snap } = useApp();
  const s = snap!;
  const nav = useNav();
  const [code, setCode] = useState('');
  const [label, setLabel] = useState(s.vault?.label ?? 'This browser');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [answer, setAnswer] = useState<PairAnswerView | null>(null);
  const [frame, setFrame] = useState(0);
  const [copied, setCopied] = useState(false);
  const reduced = s.settings.motion === 'reduced';
  const now = useNow(1000);
  const nowS = BigInt(Math.floor(now / 1000));

  const parsed = useMemo(() => {
    const t = code.trim();
    if (!t) return null;
    try {
      return { offer: parsePairingOffer(t, { supportedChainIds: pairChains(s.flavour), nowSeconds: BigInt(Math.floor(Date.now() / 1000)) }) };
    } catch (e) {
      return { error: e instanceof PairingError ? (PAIR_PARSE_TEXT[e.code] ?? e.message) : "That isn't a linking code." };
    }
  }, [code, s.flavour]);
  const offer = parsed && 'offer' in parsed ? parsed.offer : null;
  const expiry = answer ? BigInt(answer.expiry) : offer?.expiry;
  const left = expiry !== undefined ? Math.max(0, Number(expiry - nowS)) : 0;
  const expired = expiry !== undefined && left === 0;
  const chainName = (id: number) => CHAINS.find((c) => c.id === id)?.name ?? `Network ${id}`;

  // Animated QR: one part at a time. With reduced motion it waits for "Next part".
  useEffect(() => {
    if (!answer || reduced || answer.frames.length < 2) return;
    const id = window.setInterval(() => setFrame((f) => (f + 1) % answer.frames.length), 900);
    return () => window.clearInterval(id);
  }, [answer, reduced]);

  const unlock = async () => {
    setBusy(true);
    setErr(null);
    try {
      await send('vault.unlock', { passphrase: pass });
      setPass('');
    } catch (e) {
      setErr(e instanceof ClientError && e.code === 'bad_passphrase' ? 'Wrong passphrase.' : e instanceof ClientError && e.code === 'weak_kdf' ? 'This key needs to be re-locked with stronger settings first. Open Device key to do it.' : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const doAnswer = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await send<PairAnswerView>('vault.pairAnswer', { offer: code.trim(), label: label.trim() });
      // Remember the vault (public address only) so its screen opens here once the other device has approved this key.
      await send('vaults.save', { chainId: r.chainId, address: r.vault.toLowerCase(), label: `Vault ${r.vault.slice(0, 6)}…${r.vault.slice(-4)}`, origin: 'linked' }).catch(() => undefined);
      setFrame(0);
      setCopied(false);
      setAnswer(r);
    } catch (e) {
      setErr(e instanceof ClientError && e.code === 'locked' ? 'Your device key locked itself. Unlock it, then try again.' : (e as Error).message.replace(/ \([a-z_]+\)$/, ''));
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    setAnswer(null);
    setCode('');
    setErr(null);
    setCopied(false);
  };

  return (
    <div className="x-screen x-screen--wide">
      <ScreenHeader title="Link a device" kicker={<Maturity feature="device-authorization" />} />
      {answer ? (
        <>
          <p className="x-lede">Now look at your other device. It should show the same code and the same key fingerprint.</p>
          <Receipt title="Your linking code">
            <p className="x-sas om-data" data-testid="pair-sas" aria-label={`Linking code ${answer.sas.split('').join(' ')}`}>
              {answer.sas}
            </p>
            <RuledList dense>
              <Row label="Key fingerprint" value={<span data-testid="pair-fingerprint">{answer.fingerprint}</span>} />
              <Row label="Vault" value={answer.vault} />
              <Row label="Network" value={`${chainName(answer.chainId)} (${answer.chainId})`} data={false} />
              <Row label="Time left" value={expired ? 'Ran out' : mmss(left)} data={false} />
            </RuledList>
            <Note>
              Your other device must show the same code and fingerprint. It then approves this device on the vault; until that is confirmed on chain, this device can't move anything.
            </Note>
            {expired ? <Note tone="signal">Time ran out. Make a new linking code on your other device and start again.</Note> : null}
          </Receipt>
          {!expired ? (
            <Receipt title="Give this answer to your other device">
              <p className="x-body">Point your other device's camera at the moving code below, or copy the answer and paste it there.</p>
              <div className="x-receive">
                <QR value={answer.frames[frame % answer.frames.length]!} ecc="L" size={260} caption={`Part ${(frame % answer.frames.length) + 1} of ${answer.frames.length}`} />
              </div>
              <div className="x-actions x-actions--row">
                <Button
                  variant="ink"
                  onClick={() => {
                    copyText(answer.text);
                    setCopied(true);
                  }}
                  data-testid="pair-copy"
                >
                  {copied ? 'Copied' : 'Copy answer'}
                </Button>
                {reduced && answer.frames.length > 1 ? (
                  <Button variant="outline" onClick={() => setFrame((f) => (f + 1) % answer.frames.length)}>
                    Next part
                  </Button>
                ) : null}
              </div>
              <details className="x-perm">
                <summary>
                  <span className="x-micro">Text</span> Show the answer as text
                </summary>
                <textarea className="om-input om-data x-pairtext" readOnly rows={6} value={answer.text} spellCheck={false} data-testid="pair-answer-text" aria-label="Answer text" onFocus={(e) => e.currentTarget.select()} />
              </details>
              <p className="x-fine">The answer holds this device's public key and a proof that this device has the matching key. It holds no secret.</p>
            </Receipt>
          ) : null}
          <div className="x-actions x-actions--row">
            <Button variant="outline" onClick={restart}>
              Start again
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="x-lede">Linking lets this browser approve for a vault you already have on another device. This browser keeps its own key; it never leaves here.</p>
          <RuledList>
            <Row label="1" value="On your other device (where your vault is), choose “Link a device”. It shows a linking code." data={false} />
            <Row label="2" value="Copy that code and paste it below." data={false} />
            <Row label="3" value="Both screens show the same six-digit code. Check that they match." data={false} />
            <Row label="4" value="Your other device approves this browser. Nothing else changes until that is confirmed on chain." data={false} />
          </RuledList>
          {snapUnreadable(s, 'vault') ? <Unreadable what="vault" /> : null}
          <Receipt title="Paste the linking code">
            <Field label="Linking code" hint="It starts with omega-pair: and runs out after 5 minutes." {...(parsed && 'error' in parsed ? { error: parsed.error } : {})}>
              {(p) => <textarea {...p} className="om-input om-data" rows={3} value={code} onChange={(e) => (setCode(e.target.value), setErr(null))} spellCheck={false} autoComplete="off" placeholder="omega-pair:v1?…" data-testid="pair-offer" />}
            </Field>
            {offer ? (
              <>
                <RuledList dense>
                  <Row label="Vault" value={<span data-testid="pair-vault">{offer.vault}</span>} />
                  <Row label="Network" value={`${chainName(offer.chainId)} (${offer.chainId})`} data={false} />
                  <Row label="Time left" value={expired ? 'Ran out' : mmss(left)} data={false} />
                </RuledList>
                <Note tone="signal">Only continue if your other device shows this vault right now. If someone sent you this code, stop.</Note>
              </>
            ) : null}
          </Receipt>
          {offer && !expired ? (
            <Receipt title="Answer from this browser">
              {s.lock === 'no_key' ? (
                <>
                  <p className="x-body">This browser has no device key yet. Make one first (it takes a minute), then come back here with a fresh linking code.</p>
                  <div className="x-actions">
                    <Button variant="ink" onClick={() => nav.go('vault')}>
                      Create a device key
                    </Button>
                  </div>
                </>
              ) : s.lock === 'locked' ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void unlock();
                  }}
                >
                  <p className="x-body">Your device key is locked. Unlock it to answer.</p>
                  <Pass label="Passphrase" value={pass} onChange={setPass} autoFocus />
                  <div className="x-actions">
                    <Button variant="ink" type="submit" disabled={busy || !pass} busy={busy}>
                      Unlock
                    </Button>
                  </div>
                </form>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void doAnswer();
                  }}
                >
                  <Field label="Name for this device" hint="Your other device shows this name. Letters, numbers and single spaces.">
                    {(p) => <input {...p} className="om-input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} data-testid="pair-label" />}
                  </Field>
                  <div className="x-actions">
                    <Button variant="ink" type="submit" disabled={busy || !label.trim()} busy={busy}>
                      Answer
                    </Button>
                    <p className="x-fine">This proves this browser has its key. It approves nothing and sends nothing by itself.</p>
                  </div>
                </form>
              )}
            </Receipt>
          ) : null}
        </>
      )}
      {err ? <Note tone="signal">{err}</Note> : null}
    </div>
  );
}
