/**
 * Device linking (docs/key-lifecycle.md §5) and timelocked recovery (§8) on the web.
 *
 *  - LinkDevice (the vault device, A): show the one-time linking code; receive the new device's answer (camera or
 *    pasted text); show the 6-digit code and key fingerprint; the user types the code they see on the new device; this
 *    device's key signs ENROLL_DEVICE; the wallet sends it after the usual review.
 *  - JoinVault (the new device, B): paste or scan the linking code, check it names a real Omega vault, make a key here,
 *    show the 6-digit code, fingerprint and the answer (animated QR + text), wait until the vault lists the key.
 *  - RecoverVault (all devices lost): recovery kit + a new key made here start the timelocked recovery.
 *  - RecoveryPanel (on every vault): countdown; cancel from an active device in this browser; finish after the wait.
 *
 * Passphrases are copied out of React state and cleared before they go to the key worker.
 */
import { walletController } from '../state/app.ts';
import { isVaultPhrase } from '@omega/crypto';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Field, QR, Receipt, Row, RuledList, Stamp, useFeedback } from '@omega/design';
import {
  buildCancelRecoveryAction,
  buildRecoveryRequest,
  formatRecoveryCountdown,
  PairingApprover,
  PairingError,
  parsePairingOffer,
  recoveryPhase,
  type VerifiedPairing,
} from '@omega/crypto';
import { getAddress, isAddress } from 'viem';
import { HelpTip, Note, fmtDate } from '../app/ui.tsx';
import { useNow, useView } from '../app/hooks.ts';
import { readClient } from '../data/clients.ts';
import { useQuery } from '../data/queryCache.ts';
import { keyClient } from '../vault/keyClient.ts';
import { WEB_PAIRING_CHAINS } from '../vault/keyOps.ts';
import { containerBytes, publicKeyBytes, saveDeviceKey, type DeviceKeyRecord } from '../vault/keyStore.ts';
import { fingerprint, vaultNetworkName, upsertVault, vaultFactoriesFor, vaultFactoryFor, vaultsStore, type VaultRecord } from '../flows/vault.ts';
import {
  buildCancelRecoveryTx,
  buildEnrollDeviceTx,
  buildFinalizeRecoveryTx,
  buildInitiateRecoveryTx,
  checkCancelRecoveryTx,
  checkEnrollDeviceTx,
  checkFinalizeRecoveryTx,
  checkInitiateRecoveryTx,
  isDeviceActiveOnChain,
  readRecoveryState,
  vaultStepFeeText,
  type RecoveryState,
} from '../flows/vaultActions.ts';
import { prepareVaultStep, VaultStepAuto, VaultStepReview, type VaultStep } from './VaultSteps.tsx';

const nowS = () => BigInt(Math.floor(Date.now() / 1000));
const ZERO32 = `0x${'0'.repeat(64)}`;

const PAIRING_TEXT: Record<PairingError['code'], string> = {
  format: 'This isn’t a complete Omega linking answer. Copy all of it and try again.',
  version: 'This answer comes from a version this page doesn’t support.',
  unsupported_chain: 'This code is for a network this page doesn’t support.',
  expired: 'The linking code has expired. Show a new one and start again.',
  too_far_future: 'This code has a strange expiry time. It may be fake.',
  unknown_session: 'This answer doesn’t belong to the code shown here. Start again.',
  session_used: 'This linking code was already used. Show a new one.',
  bad_possession: 'Stop: the check failed. Don’t approve this device.',
  label: 'The device name is too long or contains hidden characters.',
};

const pairingMessage = (e: unknown) => (e instanceof PairingError ? (e.code === 'bad_possession' && /code you typed/.test(e.message) ? 'The code you typed is not the code this page worked out. If the new device shows a different code, stop: the answer did not come from it.' : PAIRING_TEXT[e.code]) : (e as Error).message);
const passMessage = (e: unknown) => (/passphrase|decrypt|auth|tag/i.test((e as Error).message) ? 'Wrong passphrase.' : (e as Error).message);

function copy(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

/** Recovery state of a vault, re-read every 10 s; secondsLeft is counted on the chain's clock. */
export function useRecoveryState(chainId: number, vault: string | null | undefined) {
  return useQuery<RecoveryState | null>(
    vault ? `vault:recovery:${chainId}:${vault}` : null,
    async () => {
      const rc = readClient(chainId);
      const s = await readRecoveryState(rc, vault as `0x${string}`);
      return { data: s, source: rc.provider, ...(s ? { block: s.block } : {}) };
    },
    { refetchMs: 10_000, maxAgeMs: 5_000, timeoutMs: 8_000 },
  );
}

// ---- A: the vault device --------------------------------------------------------------------------------------------

type BarcodeDetectorLike = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

/** Camera reader for the new device's animated answer, where the browser has a QR detector. */
function AnswerCamera({ onFrame, onStop }: { onFrame: (text: string) => void; onStop: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const Detector = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => BarcodeDetectorLike }).BarcodeDetector;
    if (!Detector) return onStop();
    const det = new Detector({ formats: ['qr_code'] });
    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment' } })
      .then((s) => {
        stream = s;
        if (video.current) {
          video.current.srcObject = s;
          void video.current.play();
        }
        timer = setInterval(() => {
          if (!video.current) return;
          void det.detect(video.current).then((codes) => codes.forEach((c) => onFrame(c.rawValue))).catch(() => undefined);
        }, 250);
      })
      .catch(() => onStop());
    return () => {
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onFrame, onStop]);
  return <video ref={video} muted playsInline style={{ width: 260, borderRadius: 12 }} aria-label="Camera: point it at the new device’s moving code" />;
}

export function LinkDevice({ rec, device, onDone }: { rec: VaultRecord; device: DeviceKeyRecord; onDone: () => void }) {
  const v = useView();
  const now = useNow(1000);
  const { toast } = useFeedback();
  const vault = rec.address as `0x${string}`;
  const approver = useMemo(() => new PairingApprover({ chainId: rec.chainId, vault, approverKeyHash: rec.deviceKeyHash as `0x${string}` }), [rec.chainId, vault, rec.deviceKeyHash]);
  const [offer, setOffer] = useState<{ uri: string; expiresAt: number } | null>(null);
  const [answer, setAnswer] = useState('');
  const [verified, setVerified] = useState<VerifiedPairing | null>(null);
  const [code, setCode] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<VaultStep | null>(null);
  const [camera, setCamera] = useState(false);
  const [frames, setFrames] = useState<{ got: number; total: number }>({ got: 0, total: 0 });
  const left = offer ? Math.max(0, Math.round((offer.expiresAt - now) / 1000)) : 0;
  const hasDetector = typeof window !== 'undefined' && 'BarcodeDetector' in window;

  const start = () => {
    const o = approver.start(nowS());
    setOffer({ uri: o.qr, expiresAt: Number(o.offer.expiry) * 1000 });
    setVerified(null);
    setAnswer('');
    setCode('');
    setErr(null);
    setStep(null);
    setFrames({ got: 0, total: 0 });
  };
  const onFrame = useMemo(
    () => (text: string) => {
      if (!text.startsWith('omega-pairresp:')) return;
      try {
        const r = approver.addFrame(text, nowS());
        setFrames(approver.progress());
        if (r) {
          setVerified(r);
          setCamera(false);
        }
      } catch (e) {
        setCamera(false);
        setErr(pairingMessage(e));
      }
    },
    [approver],
  );

  if (step) {
    return (
      <div className="w-stack" data-testid="link-review">
        <p className="om-micro">Add device · {verified?.label}</p>
        <VaultStepReview
          step={step}
          onSubmitted={() => {
            toast({ title: 'Device approval sent', body: 'The new device can approve vault moves once the network confirms it.' });
            onDone();
          }}
          onClose={() => (setStep(null), setOffer(null), setVerified(null))}
        />
      </div>
    );
  }

  return (
    <div className="w-stack" data-testid="link-device">
      <p className="om-micro">Add another device</p>
      {!offer || (left <= 0 && !verified) ? (
        <Button variant="outline" onClick={start} data-testid="pair-start">
          {offer ? 'Code expired, show a new one' : 'Show linking code'}
        </Button>
      ) : !verified ? (
        <Receipt title="Link a device" stamp={<Stamp kind="pending" size="sm" detail={`${left} s`} />} pending>
          <QR value={offer.uri} caption={`${vaultNetworkName(rec.chainId)} ${rec.chainId} · expires in ${left} s · works once`} size={200} />
          <p className="w-fresh">Open Omega on the new device and choose “Link this device”. Scan this code, or copy the text below to it. The code holds no secrets.</p>
          <div className="w-row">
            <input className="om-input" readOnly value={offer.uri} aria-label="Linking code as text" data-testid="pair-offer-text" onFocus={(e) => e.currentTarget.select()} />
            <Button variant="quiet" size="sm" onClick={() => copy(offer.uri)}>
              Copy
            </Button>
          </div>
          <p className="om-micro">Then bring the new device’s answer here</p>
          {hasDetector ? (
            camera ? (
              <>
                <AnswerCamera onFrame={onFrame} onStop={() => setCamera(false)} />
                <p className="w-fresh" role="status">{frames.total ? `Parts ${frames.got} / ${frames.total}` : 'Waiting for the first part…'}</p>
              </>
            ) : (
              <Button variant="quiet" size="sm" onClick={() => setCamera(true)}>
                Scan the answer with the camera
              </Button>
            )
          ) : null}
          <Field label="Or paste the answer text" hint="The new device shows it under its moving code (“Copy answer”).">
            {(c) => <textarea {...c} className="om-input" rows={3} value={answer} onChange={(e) => setAnswer(e.target.value)} spellCheck={false} data-testid="pair-answer" />}
          </Field>
          <div>
            <Button
              variant="ink"
              disabled={!answer.trim()}
              data-testid="pair-check"
              onClick={() => {
                setErr(null);
                try {
                  setVerified(approver.addText(answer, nowS()));
                } catch (e) {
                  setErr(pairingMessage(e));
                }
              }}
            >
              Check the answer
            </Button>
          </div>
        </Receipt>
      ) : (
        <form
          className="w-stack"
          aria-label="Compare the code and approve"
          onSubmit={async (e) => {
            e.preventDefault();
            setErr(null);
            if (!v.account || v.accountSource !== 'wallet') return setErr('Connect a wallet to send the approval. It only pays the network fee.');
            if (code.replace(/\s/g, '') !== verified.sas.replace(/\s/g, '')) return setErr(pairingMessage(new PairingError('bad_possession', 'code you typed')));
            const pw = pass;
            setPass('');
            try {
              setBusy('Checking your passphrase…');
              const unlock = await keyClient.checkUnlock(containerBytes(device), pw);
              if (!unlock.ok) throw new Error('Wrong passphrase.');
              setBusy('Reading the vault…');
              const rc = readClient(rec.chainId);
              const st = await readRecoveryState(rc, vault);
              if (!st) throw new Error('The vault was not found on this network.');
              const action = approver.approve({ sasConfirmed: true, typedCode: code, nonce: st.nonce, nowSeconds: nowS() });
              setBusy('Signing the approval on this device…');
              const domain = { chainId: rec.chainId, vault };
              const proof = await keyClient.signAction(containerBytes(device), pw, domain, action);
              const tx = buildEnrollDeviceTx(rec.chainId, vault, action, { publicKey: publicKeyBytes(device), signature: proof.signature }, { publicKey: verified.response.publicKey, possessionSignature: verified.response.possessionSignature });
              const checks = checkEnrollDeviceTx(tx, vault, { newKeyHash: verified.newDeviceKeyHash, challengeHash: verified.challengeHash, nonce: st.nonce, approverKeyHash: rec.deviceKeyHash as `0x${string}` });
              setStep(
                await prepareVaultStep({
                  account: v.account,
                  env: v.env,
                  tx,
                  title: `Add device “${verified.label}”`,
                  summary: `ENROLL_DEVICE ${fingerprint(verified.newDeviceKeyHash)} → ${vault}`,
                  recipient: vault,
                  checks,
                  intent: { kind: 'other', recipient: vault },
                  values: {
                    recipient: `${vault} (your vault)`,
                    amount: 'No money moves',
                    balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
                    permissions: [`New device “${verified.label}” (key ${verified.fingerprint}) can approve moves from this vault, like this one`, `Code compared on both screens: ${verified.sas}`],
                    feeOmega: vaultStepFeeText('enroll'),
                    minReceived: 'Not applicable',
                    expiresAt: Number(action.expiry) * 1000,
                  },
                }),
              );
              setBusy(null);
            } catch (x) {
              setBusy(null);
              setErr(x instanceof PairingError ? pairingMessage(x) : passMessage(x));
            }
          }}
        >
          <Receipt title="Same code on both screens?" stamp={<Stamp kind="pending" size="sm" detail={left > 0 ? `${left} s` : 'expired'} />} pending>
            <p className="w-sas" data-testid="pair-sas" style={{ fontSize: '2.4rem', fontVariantNumeric: 'tabular-nums', letterSpacing: '0.2em', margin: 0 }}>
              {verified.sas}
            </p>
            <RuledList dense>
              <Row label="Key fingerprint" value={verified.fingerprint} />
              <Row label="Device name" value={verified.label} />
              <Row label="Proved it holds its key" value="Yes, checked here (ML-DSA-65)" />
              <Row label="Vault · network" value={`${vault} · ${rec.chainId}`} />
            </RuledList>
          </Receipt>
          <Note k="Stop if it differs" tone="warn">
            The new device must show exactly this 6-digit code and this key fingerprint. If anything is different, the answer did not come from the device in your hand: close this and start again.
          </Note>
          <Field label="Type the 6-digit code shown on the new device">{(c) => <input {...c} className="om-input" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" data-testid="pair-code" />}</Field>
          <Field label="Device passphrase (this browser)" hint="Signs the approval on this device. Never sent anywhere.">
            {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="pair-device-pass" />}
          </Field>
          <div className="w-row">
            <Button type="submit" variant="ink" arrow busy={!!busy} disabled={left <= 0 || !code.trim()} data-testid="pair-sign">
              Approve this device and review
            </Button>
            <Button variant="quiet" onClick={() => (setOffer(null), setVerified(null))}>
              Cancel
            </Button>
          </div>
          {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
        </form>
      )}
      {err ? <Note k="Linking stopped" tone="warn">{err}</Note> : null}
    </div>
  );
}

// ---- B: the new device -------------------------------------------------------------------------------------------------

interface JoinState {
  chainId: number;
  vault: `0x${string}`;
  keyHash: `0x${string}`;
  sas: string;
  fingerprint: string;
  frames: string[];
  text: string;
  label: string;
}

/** `onStarted`: called once this browser answered a linking code (the parent keeps the section open until done). */
export function JoinVault({ onStarted, chainId: viewChain }: { onStarted?: () => void; chainId?: number } = {}) {
  const v = useView();
  const chainId = viewChain ?? v.chainId;
  const now = useNow(650);
  const [text, setText] = useState('');
  const [ctx, setCtx] = useState<null | { uri: string; chainId: number; vault: `0x${string}`; expiry: number; approver: string; isVault: boolean }>(null);
  const [label, setLabel] = useState('This browser');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [joined, setJoined] = useState<JoinState | null>(null);
  const [linked, setLinked] = useState(false);
  const left = ctx ? Math.max(0, Math.round((ctx.expiry * 1000 - now) / 1000)) : 0;

  // Wait until the vault lists this key (the other device approved and the network confirmed it).
  useEffect(() => {
    if (!joined || linked) return;
    let stop = false;
    const tick = async () => {
      try {
        const rc = readClient(joined.chainId);
        if (await isDeviceActiveOnChain(rc, joined.vault, joined.keyHash)) {
          const st = await readRecoveryState(rc, joined.vault);
          if (stop || !st) return;
          upsertVault({
            ...(walletController().store.get().account ? { owners: [walletController().store.get().account!.toLowerCase()] } : {}),
            id: `vault_link_${joined.vault.slice(2, 10)}_${joined.keyHash.slice(2, 8)}`,
            label: `Linked vault ${joined.vault.slice(0, 8)}…`,
            chainId: joined.chainId,
            deviceKeyHash: joined.keyHash,
            recoveryKeyHash: st.recoveryKeyHash,
            recoveryDelay: st.recoveryDelay.toString(),
            userSalt: ZERO32,
            challengeHash: ZERO32,
            factory: vaultFactoryFor(joined.chainId, null) ?? null,
            predicted: null,
            address: joined.vault,
            createJobId: null,
            kit: { createdAt: Date.now(), downloaded: true, verifiedAt: null, verifiedAgainst: null },
            createdAt: Date.now(),
            origin: 'linked',
          });
          setLinked(true);
        }
      } catch {
        /* keep waiting */
      }
    };
    void tick();
    const t = setInterval(() => void tick(), 4000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [joined, linked]);

  if (joined) {
    const frame = joined.frames[Math.floor(now / 650) % joined.frames.length]!;
    return (
      <div className="w-stack" data-testid="link-answer">
        <Receipt title={linked ? 'Linked' : 'Show this to your other device'} stamp={<Stamp kind={linked ? 'final' : 'pending'} size="sm" detail={linked ? 'active on the vault' : 'waiting for approval'} />} pending={!linked}>
          <p className="om-micro">Your other device must show the same code and fingerprint</p>
          <p data-testid="link-sas" style={{ fontSize: '2.4rem', fontVariantNumeric: 'tabular-nums', letterSpacing: '0.2em', margin: 0 }}>
            {joined.sas}
          </p>
          <Row label="Key fingerprint" value={joined.fingerprint} />
          <Row label="Vault" value={joined.vault} />
          {!linked ? (
            <>
              <QR value={frame} caption={`Moving code · ${joined.frames.length} parts · no secrets inside`} size={220} />
              <Field label="Or copy the answer as text" hint="Paste it on the other device if it has no camera.">
                {(c) => <textarea {...c} className="om-input" rows={3} readOnly value={joined.text} data-testid="link-answer-text" onFocus={(e) => e.currentTarget.select()} />}
              </Field>
              <div>
                <Button variant="quiet" size="sm" onClick={() => copy(joined.text)}>
                  Copy answer
                </Button>
              </div>
              <p className="w-fresh" role="status">
                Waiting for your other device to approve. This device can’t move anything until the vault lists its key.
              </p>
            </>
          ) : (
            <p className="w-fresh" role="status" data-testid="link-done">
              Linked. This browser’s key is now active on the vault, so it can approve moves too. You’ll find the vault under “Your vaults on this network”.
            </p>
          )}
        </Receipt>
      </div>
    );
  }

  return (
    <form
      className="w-stack"
      aria-label="Link this browser to a vault"
      data-testid="join-vault"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr(null);
        if (!ctx) {
          try {
            const o = parsePairingOffer(text, { supportedChainIds: WEB_PAIRING_CHAINS, nowSeconds: nowS() });
            if (o.chainId !== chainId) return setErr(`This code is for chain ${o.chainId}. Switch the network to it first.`);
            const factories = vaultFactoriesFor(o.chainId, null);
            let isVault = false;
            if (factories.length) {
              const st = await readRecoveryState(readClient(o.chainId), o.vault, factories);
              isVault = !!st?.isOmegaVault;
            }
            if (factories.length && !isVault) return setErr('This code names an address that is not an Omega vault. Don’t continue.');
            setCtx({ uri: text.trim(), chainId: o.chainId, vault: o.vault, expiry: Number(o.expiry), approver: o.approverKeyPrefix, isVault });
          } catch (x) {
            setErr(pairingMessage(x));
          }
          return;
        }
        if (p1.length < 10) return setErr('Device passphrase: at least 10 characters.');
        if (p1 !== p2) return setErr('Device passphrases do not match.');
        const pw = p1;
        setP1('');
        setP2('');
        try {
          setBusy('Making this browser’s key and the answer… this can take a few seconds.');
          const a = await keyClient.answerPairing(ctx.uri, label.trim(), pw);
          await saveDeviceKey({ keyHash: a.keyHash, label: `${label.trim()} · linked`, chainId: a.chainId, publicKey: a.publicKey, container: a.container, vault: a.vault });
          setJoined({ chainId: a.chainId, vault: a.vault, keyHash: a.keyHash, sas: a.sas, fingerprint: a.fingerprint, frames: a.frames, text: a.text, label: label.trim() });
          onStarted?.();
          setBusy(null);
        } catch (x) {
          setBusy(null);
          setErr(pairingMessage(x));
        }
      }}
    >
      <p className="om-micro">Link this browser to a vault you already have</p>
      {!ctx ? (
        <>
          <p className="w-fresh">On the device that already opens your vault, press “Show linking code”. Copy its text here (or type it).</p>
          <Field label="Linking code">{(c) => <textarea {...c} className="om-input" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="omega-pair:v1?…" spellCheck={false} data-testid="link-offer" />}</Field>
          <div>
            <Button type="submit" variant="outline" arrow disabled={!text.trim()} data-testid="link-offer-check">
              Check the code
            </Button>
          </div>
        </>
      ) : (
        <>
          <RuledList dense>
            <Row label="Vault" value={ctx.vault} end={ctx.isVault ? <Stamp kind="final" size="sm" detail="Omega vault" /> : undefined} />
            <Row label="Network" value={String(ctx.chainId)} />
            <Row label="Approved by the device whose key starts" value={ctx.approver.slice(0, 8)} />
            <Row label="Code expires in" value={`${left} s`} unknown={left <= 0} />
          </RuledList>
          <Note k="Only if it’s yours" tone="warn">Only continue if your other device shows this vault right now and you started this yourself.</Note>
          <Field label="Name for this browser (shown on the other device)">{(c) => <input {...c} className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} data-testid="link-label" />}</Field>
          <Field label="Passphrase for this browser’s key" hint="At least 10 characters. It locks the key on this browser only.">
            {(c) => <input {...c} type="password" className="om-input" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" data-testid="link-pass" />}
          </Field>
          <Field label="Repeat the passphrase">{(c) => <input {...c} type="password" className="om-input" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" data-testid="link-pass2" />}</Field>
          <div className="w-row">
            <Button type="submit" variant="ink" busy={!!busy} disabled={left <= 0} data-testid="link-answer-make">
              Make key and show code
            </Button>
            <Button variant="quiet" onClick={() => (setCtx(null), setText(''))}>
              Back
            </Button>
          </div>
        </>
      )}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? <Note k="Stopped" tone="warn">{err}</Note> : null}
    </form>
  );
}

// ---- Recovery ---------------------------------------------------------------------------------------------------------

/**
 * Recovery with the 24 words (or a kit). `into`: an imported vault this browser has no key for yet: the address is
 * fixed and the new key lands on that same vault card (owner 2026-12-18: "Unlock" did nothing on an imported vault).
 */
export function RecoverVault({ into, onCancel, preset, onDone }: { into?: VaultRecord; onCancel?: () => void; preset?: { words: string; pass: string }; onDone?: () => void } = {}) {
  const v = useView();
  // The vault's own network (a Base vault on the Base view), else the environment's chain.
  const chainId = into?.chainId ?? v.chainId;
  const { toast } = useFeedback();
  const [vaultText, setVaultText] = useState(into?.address ?? '');
  const [kit, setKit] = useState<File | null>(null);
  const [kitPass, setKitPass] = useState('');
  // Owner 2026-12-17: vaults are backed up by 24 words now; the kit file stays for older vaults.
  const [use, setUse] = useState<'words' | 'kit'>('words');
  const [phrase, setPhrase] = useState('');
  const [label, setLabel] = useState('Recovered browser');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<null | { step: VaultStep; record: VaultRecord }>(null);

  const submit = async (given?: { words: string; pass: string }) => {
    setErr(null);
    if (!v.account || v.accountSource !== 'wallet') return setErr('Connect a wallet to send the recovery request. It only pays the network fee and gets no control over the vault.');
    const addr = vaultText.trim();
    if (!isAddress(addr)) return setErr('Type the vault address (0x followed by 40 letters and numbers).');
    if (use === 'kit' && !kit) return setErr('Choose your recovery kit file (.omgk).');
    if (use === 'words' && !isVaultPhrase(given?.words ?? phrase)) return setErr('Type your 24 words, in order, with a space between them.');
    const words = given?.words ?? phrase;
    setPhrase('');
    const a1 = given?.pass ?? p1;
    const a2 = given?.pass ?? p2;
    if (a1.length < 10) return setErr('New device passphrase: at least 10 characters.');
    if (a1 !== a2) return setErr('New device passphrases do not match.');
    const vault = addr.toLowerCase() as `0x${string}`;
    const pw = a1;
    const kpw = kitPass;
    setP1('');
    setP2('');
    setKitPass('');
    try {
      setBusy('Reading the vault…');
      const rc = readClient(chainId);
      const factories = vaultFactoriesFor(chainId, null);
      const st = await readRecoveryState(rc, vault, factories);
      if (!st) throw new Error('There is no contract at this address on this network.');
      if (factories.length && !st.isOmegaVault) throw new Error('This address is not an Omega vault.');
      if (st.pending.executeAfter !== 0n) throw new Error('A recovery for this vault is already waiting. It shows on the vault below once this browser holds its key; otherwise wait or ask your other device to cancel it.');
      const domain = { chainId: chainId, vault };
      setBusy('Making a new key for this browser…');
      const dk = await keyClient.createDeviceKey(pw, chainId);
      if (!dk.selfTest) throw new Error('Device key self-test failed.');
      await saveDeviceKey({ keyHash: dk.keyHash, label: `${label.trim() || 'Recovered browser'} · recovery`, chainId: chainId, publicKey: dk.publicKey, container: dk.container, vault });
      const request = buildRecoveryRequest({ newDeviceKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, nowSeconds: st.chainNow });
      setBusy('Proving this browser holds its new key…');
      const pop = await keyClient.signPossession(dk.container, pw, domain, 1, request.challengeHash);
      setBusy(use === 'words' ? 'Signing with your 24 words (separate session)…' : 'Opening the recovery kit (separate session)…');
      const rs = use === 'words' ? await keyClient.signRecoveryPhrase(words, domain, st.recoveryKeyHash, request) : await keyClient.signRecovery(new Uint8Array(await kit!.arrayBuffer()), kpw, domain, st.recoveryKeyHash, request);
      const tx = buildInitiateRecoveryTx(chainId, vault, request, rs, pop);
      const checks = checkInitiateRecoveryTx(tx, vault, { recoveryKeyHash: st.recoveryKeyHash, newKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, chainNow: st.chainNow });
      const days = Number(st.recoveryDelay) / 86_400;
      const record: VaultRecord = {
        id: into?.id ?? `vault_recover_${vault.slice(2, 12)}`,
        label: into?.label ?? `Recovered vault ${vault.slice(0, 8)}…`,
        chainId: chainId,
        deviceKeyHash: dk.keyHash.toLowerCase(),
        recoveryKeyHash: st.recoveryKeyHash,
        recoveryDelay: st.recoveryDelay.toString(),
        userSalt: ZERO32,
        challengeHash: request.challengeHash,
        factory: st.madeBy ?? factories[0] ?? null,
        predicted: null,
        address: vault,
        createJobId: null,
        kit: { createdAt: Date.now(), downloaded: true, verifiedAt: Date.now(), verifiedAgainst: 'onchain' },
        createdAt: Date.now(),
        origin: 'recovered',
        ...(use === 'words' ? { backup: 'words' as const } : {}),
      };
      const s = await prepareVaultStep({
        account: v.account,
        env: v.env,
        tx,
        title: 'Start recovery of your vault',
        summary: `initiateRecovery → new key ${fingerprint(dk.keyHash)}`,
        recipient: vault,
        checks,
        intent: { kind: 'other', recipient: vault },
        values: {
          recipient: `${vault} (your vault)`,
          amount: 'No money moves',
          balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
          permissions: [
            days === 0 ? `This browser’s new key ${fingerprint(dk.keyHash)} becomes the vault’s only device at once (no waiting time)` : `After ${days} days, this browser’s new key ${fingerprint(dk.keyHash)} becomes the vault’s only device`,
            'Every other device of this vault stops working then',
            'Until then, any device you still have can cancel it',
          ],
          feeOmega: vaultStepFeeText('recovery'),
          minReceived: 'Not applicable',
          expiresAt: Number(request.expiry) * 1000,
        },
      });
      setStep({ step: s, record });
      setBusy(null);
    } catch (x) {
      setBusy(null);
      const m = (x as Error).message;
      setErr(/not the recovery phrase/.test(m) ? 'These 24 words are not the backup of this vault.' : /not the recovery key/.test(m) ? 'This recovery kit belongs to a different vault.' : /role/.test(m) ? 'This file is a device key, not a recovery kit.' : passMessage(x));
    }
  };
  // Import vault hands over the words and passphrase it already has: start at once, nothing typed twice.
  const started = useRef(false);
  useEffect(() => {
    if (!preset || started.current) return;
    started.current = true;
    void submit(preset);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (step && into) {
    return (
      <VaultStepAuto
        step={step.step}
        sentText="Sent. This browser gets its key as soon as the network confirms."
        onSubmitted={() => {
          upsertVault({ ...step.record, ...(v.account ? { owners: [v.account.toLowerCase()] } : {}) });
          onDone?.();
        }}
        onStopped={(m) => (setStep(null), setErr(m))}
      />
    );
  }
  if (step) {
    return (
      <div className="w-stack" data-testid="recover-review">
        <p className="om-micro">Start recovery</p>
        <VaultStepReview
          step={step.step}
          onSubmitted={() => {
            upsertVault({ ...step.record, ...(v.account ? { owners: [v.account.toLowerCase()] } : {}) });
            toast({ title: 'Recovery started', body: 'The waiting time has begun. Your vault shows the countdown.' });
          }}
          onClose={() => (setStep(null), onDone?.())}
        />
        <div>
          <Button variant="quiet" onClick={() => (setStep(null), onDone?.())}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  if (preset)
    return (
      <div className="w-stack" data-testid="recover-vault">
        <p className="om-micro">Giving this browser its key for {into?.label ?? 'the vault'}</p>
        {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
        {err ? <Note k="Stopped" tone="warn">{err}</Note> : null}
        {err || !busy ? (
          <div className="w-row">
            {err ? (
              <Button variant="ink" onClick={() => void submit(preset)}>
                Try again
              </Button>
            ) : null}
            {onCancel ? (
              <Button variant="quiet" onClick={onCancel}>
                Cancel
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  return (
    <form
      className="w-stack"
      aria-label="Recover a vault"
      data-testid="recover-vault"
      onSubmit={(e) => (e.preventDefault(), void submit())}
    >
      <p className="om-micro w-delay__k">
        {into ? 'Type your 24 words once more' : 'Lost every device? Recover with your 24 words'}
        <HelpTip label="recovery">{into ? 'Omega never saves your words, so they are needed again for this step. ' : ''}Your 24 words and a new key made here start a recovery. Nothing changes until the waiting time you chose has passed, and any device you still have can cancel it in that time. Recovery has no Omega fee.</HelpTip>
      </p>
      {into ? null : <Field label="Vault address">{(c) => <input {...c} className="om-input" value={vaultText} onChange={(e) => setVaultText(e.target.value)} spellCheck={false} placeholder="0x…" data-testid="recover-vault-addr" />}</Field>}
      {use === 'words' ? (
        <>
          <Field label="Your 24 words">
            {(c) => <textarea {...c} className="om-input notranslate" translate="no" rows={3} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} data-testid="recover-words" />}
          </Field>
          {into ? null : (
            <Button variant="quiet" onClick={() => setUse('kit')} data-testid="recover-use-kit">
              I have a recovery kit file instead
            </Button>
          )}
        </>
      ) : (
        <>
          <input type="file" accept=".omgk,application/octet-stream" aria-label="Recovery kit file" onChange={(e) => setKit(e.target.files?.[0] ?? null)} data-testid="recover-kit-file" />
          <Field label="Recovery passphrase">{(c) => <input {...c} type="password" className="om-input" value={kitPass} onChange={(e) => setKitPass(e.target.value)} autoComplete="off" data-testid="recover-kit-pass" />}</Field>
          <Button variant="quiet" onClick={() => setUse('words')}>
            Use my 24 words instead
          </Button>
        </>
      )}
      {into ? null : <Field label="Name for this browser">{(c) => <input {...c} className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />}</Field>}
      <Field label={into ? 'New passphrase for this browser' : 'Passphrase for this browser’s new key'}>
        {(c) => <input {...c} type="password" className="om-input" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" data-testid="recover-pass" />}
      </Field>
      <Field label="Repeat the passphrase">{(c) => <input {...c} type="password" className="om-input" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" data-testid="recover-pass2" />}</Field>
      <div className="w-row">
        <Button type="submit" variant="ink" arrow busy={!!busy} data-testid="recover-start">
          {into ? 'Give this browser its key' : 'Sign and review recovery'}
        </Button>
        {onCancel ? (
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? <Note k="Stopped" tone="warn">{err}</Note> : null}
    </form>
  );
}

/**
 * Pending recovery on a vault: countdown on the chain's clock, cancel (needs an active device key in this browser),
 * finish (anyone, once the wait is over).
 */
export function RecoveryPanel({ rec, device, deviceActive, onChange }: { rec: VaultRecord; device: DeviceKeyRecord | undefined; deviceActive: boolean; onChange: () => void }) {
  const v = useView();
  const now = useNow(1000);
  const { toast } = useFeedback();
  const q = useRecoveryState(rec.chainId, rec.address);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<null | { step: VaultStep; kind: 'cancel' | 'finish'; mine?: boolean }>(null);
  const st = q.data;
  const readAt = useRef(Date.now());
  const autoFinish = useRef(false);
  useEffect(() => {
    readAt.current = Date.now();
  }, [st?.block]);
  if (!st || !rec.address) return null;
  const chainNow = st.chainNow + BigInt(Math.max(0, Math.floor((now - readAt.current) / 1000)));
  const phase = recoveryPhase(st.pending, chainNow);
  const vault = rec.address as `0x${string}`;

  if (step && step.kind === 'finish' && step.mine) {
    return (
      <div className="w-stack" data-testid="recovery-finish-auto">
        <VaultStepAuto
          step={step.step}
          sentText="Finishing… this browser can use the vault as soon as the network confirms."
          onSubmitted={() => (onChange(), q.refetch())}
          onStopped={(m) => (setStep(null), setErr(m), q.refetch())}
        />
      </div>
    );
  }
  if (step) {
    return (
      <div className="w-stack" data-testid={`recovery-${step.kind}-review`}>
        <VaultStepReview
          step={step.step}
          onSubmitted={() => {
            toast({ title: step.kind === 'cancel' ? 'Cancel sent' : 'Finishing recovery', body: 'The vault updates once the network confirms it.' });
            onChange();
            q.refetch();
          }}
          onClose={() => (setStep(null), q.refetch())}
        />
      </div>
    );
  }
  // Nothing waiting: say nothing (the vault card stays short).
  if (phase.kind === 'none') return null;
  const mine = phase.newDeviceKeyHash === rec.deviceKeyHash.toLowerCase();
  const canCancel = !!device && deviceActive && !mine;
  const executeAt = Number(phase.executeAfter) * 1000;
  // This browser's own recovery, ready to finish: open the wallet for it straight away (once per visit).
  if (mine && phase.kind === 'ready' && !autoFinish.current && !err && !busy) {
    autoFinish.current = true;
    setTimeout(() => void review('finish'), 0);
  }

  const review = async (kind: 'cancel' | 'finish') => {
    setErr(null);
    if (!v.account || v.accountSource !== 'wallet') return setErr('Connect a wallet to send this. It only pays the network fee.');
    try {
      const rc = readClient(rec.chainId);
      const fresh = await readRecoveryState(rc, vault);
      if (!fresh || fresh.pending.executeAfter === 0n) throw new Error('No recovery is waiting any more.');
      if (kind === 'finish') {
        const tx = buildFinalizeRecoveryTx(rec.chainId, vault);
        setStep({
          kind,
          mine: fresh.pending.newDeviceKeyHash.toLowerCase() === rec.deviceKeyHash.toLowerCase(),
          step: await prepareVaultStep({
            account: v.account,
            env: v.env,
            tx,
            title: 'Finish recovery',
            summary: `finalizeRecovery → ${fingerprint(fresh.pending.newDeviceKeyHash)}`,
            recipient: vault,
            checks: checkFinalizeRecoveryTx(tx, vault, fresh),
            intent: { kind: 'other', recipient: vault },
            values: {
              recipient: `${vault} (your vault)`,
              amount: 'No money moves',
              balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
              permissions: [`Key ${fingerprint(fresh.pending.newDeviceKeyHash)} becomes the vault’s only device`, 'Every other device of this vault stops working'],
              feeOmega: vaultStepFeeText('recovery'),
              minReceived: 'Not applicable',
            },
          }),
        });
        return;
      }
      if (!device) throw new Error('No device key of this vault in this browser.');
      const pw = pass;
      setPass('');
      setBusy('Signing the cancel on this device…');
      const expiry = fresh.chainNow + 900n;
      const action = buildCancelRecoveryAction({ deviceKeyHash: rec.deviceKeyHash as `0x${string}`, pendingNewDeviceKeyHash: fresh.pending.newDeviceKeyHash, nonce: fresh.nonce, expiry });
      const proof = await keyClient.signAction(containerBytes(device), pw, { chainId: rec.chainId, vault }, action);
      const tx = buildCancelRecoveryTx(rec.chainId, vault, action, { publicKey: publicKeyBytes(device), signature: proof.signature });
      setStep({
        kind,
        step: await prepareVaultStep({
          account: v.account,
          env: v.env,
          tx,
          title: 'Cancel the waiting recovery',
          summary: `CANCEL_RECOVERY ${fingerprint(fresh.pending.newDeviceKeyHash)}`,
          recipient: vault,
          checks: checkCancelRecoveryTx(tx, vault, { pendingKeyHash: fresh.pending.newDeviceKeyHash, nonce: fresh.nonce, signerKeyHash: rec.deviceKeyHash as `0x${string}` }),
          intent: { kind: 'other', recipient: vault },
          values: {
            recipient: `${vault} (your vault)`,
            amount: 'No money moves',
            balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
            permissions: [`Stops the recovery to key ${fingerprint(fresh.pending.newDeviceKeyHash)}`, 'Your devices keep working as before'],
            feeOmega: vaultStepFeeText('recovery'),
            minReceived: 'Not applicable',
            expiresAt: Number(expiry) * 1000,
          },
        }),
      });
      setBusy(null);
    } catch (x) {
      setBusy(null);
      setErr(passMessage(x));
    }
  };

  if (mine)
    return (
      <div className="w-vault__add" data-testid="recovery-panel">
        <p className="w-fresh" role="status">
          {phase.kind === 'waiting' ? `This browser gets its key for the vault in ${formatRecoveryCountdown(phase.secondsLeft)}.` : 'Last step: confirm in your wallet to give this browser its key.'}
        </p>
        <span data-testid="recovery-phase" hidden>
          {phase.kind}
        </span>
        {phase.kind === 'ready' ? (
          <Button variant="ink" arrow onClick={() => void review('finish')} data-testid="recovery-finish">
            Finish
          </Button>
        ) : null}
        {err ? <Note k="Stopped" tone="warn">{err}</Note> : null}
      </div>
    );
  return (
    <div className="w-stack" data-testid="recovery-panel">
      <Note k={mine ? 'Your recovery is waiting' : 'Recovery waiting'} tone="warn">
        {mine
          ? 'This browser started a recovery of this vault. When the waiting time is over, finish it here; then this browser’s key is the vault’s only device.'
          : 'Someone started a recovery of this vault with its backup words. If it wasn’t you, cancel it now from this device. If you do nothing, the new key takes over when the time is up.'}
      </Note>
      <RuledList dense>
        <Row label="New key" value={fingerprint(phase.newDeviceKeyHash)} end={mine ? <span className="om-micro">this browser</span> : undefined} />
        <Row label="Time left" value={phase.kind === 'waiting' ? formatRecoveryCountdown(phase.secondsLeft - (chainNow - st.chainNow > 0n ? 0n : 0n)) : 'Over: it can be finished now'} className="om-row--strong" />
        <Row label="Can be finished from" value={fmtDate(executeAt)} />
      </RuledList>
      <span data-testid="recovery-phase" hidden>
        {phase.kind}
      </span>
      {canCancel ? (
        <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void review('cancel'))}>
          <Field label="Device passphrase (this browser)" hint="Signs the cancel with this device’s key. Recovery has no Omega fee.">
            {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="recovery-cancel-pass" />}
          </Field>
          <div>
            <Button type="submit" variant="ink" busy={!!busy} data-testid="recovery-cancel">
              Cancel this recovery
            </Button>
          </div>
        </form>
      ) : null}
      {phase.kind === 'ready' ? (
        <div>
          <Button variant={mine ? 'ink' : 'outline'} arrow onClick={() => void review('finish')} data-testid="recovery-finish">
            Finish recovery
          </Button>
        </div>
      ) : null}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? <Note k="Stopped" tone="warn">{err}</Note> : null}
    </div>
  );
}

/** Vault records in this browser for a chain (used to hide the join form once linked). */
export function vaultsForChain(chainId: number): VaultRecord[] {
  return vaultsStore.get().filter((x) => x.chainId === chainId);
}

export { getAddress };
