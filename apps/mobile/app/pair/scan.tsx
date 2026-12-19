/**
 * Device B (new): explains the camera permission BEFORE the OS prompt, scans the QR-OFFER (or accepts it from a
 * verified deep link / pasted text), shows the vault/chain/expiry context and anti-spoof warnings, generates its own
 * device key, and displays the SAS plus the animated RESPONSE frames (and the same answer as copyable text) for device A
 * to scan or paste. Device A (usually the Omega website) approves and sends ENROLL_DEVICE; this phone sends nothing.
 * "Check if linked" reads isDeviceActive(keyHash) on the vault and marks the local record active.
 * Camera scanning needs a real device; the protocol logic is unit-tested in test/pairing.test.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import { PairingError } from '@omega/crypto';
import { completeMissionStep, recordError, session, setState, useApp } from '../../src/state/store';
import { acceptOffer, classifyScan, formatCountdown, markDeviceLinked, PAIRING_ERROR_TEXT, respondToOffer, type OfferContext } from '../../src/lib/pairingFlow';
import { readIsDeviceActive } from '../../src/chain/reads';
import { storeDeviceContainer } from '../../src/platform/secureKeys';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { useTheme, space } from '../../src/theme';
import { AddressBlock, Btn, Field, Note, Row, Screen, Section, Stamp, T } from '../../src/ui';
import { Qr } from '../../src/ui/Qr';

const nowS = () => BigInt(Math.floor(Date.now() / 1000));

export default function PairScan() {
  useSecretScreen('pair-scan');
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ offer?: string }>();
  const hasKey = useApp((s) => !!s.vault);
  const [perm, requestPerm] = useCameraPermissions();
  const [explained, setExplained] = useState(false);
  const [ctx, setCtx] = useState<OfferContext | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [manual, setManual] = useState('');
  const [label, setLabel] = useState(Platform.OS === 'ios' ? 'iPhone' : 'Android phone');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [resp, setResp] = useState<{ sas: string; fingerprint: string; frames: string[]; text: string; keyHash: `0x${string}` } | null>(null);
  const [copied, setCopied] = useState(false);
  const [link, setLink] = useState<{ state: 'idle' | 'checking' | 'linked' | 'not-yet' | 'error'; note?: string }>({ state: 'idle' });
  const [frame, setFrame] = useState(0);
  const [left, setLeft] = useState(0);
  const handled = useRef(false);

  const accept = (text: string) => {
    const k = classifyScan(text);
    if (k.kind === 'secret_refused' || k.kind === 'unknown') return setErr(k.message);
    if (k.kind !== 'pair_offer') return setErr('This isn\'t a linking code from an Omega device.');
    try {
      const o = acceptOffer(k.text, { nowSeconds: nowS() });
      setCtx(o);
      setLeft(o.secondsLeft);
      setErr(null);
    } catch (e) {
      setErr(e instanceof PairingError ? (e.code === 'format' && e.message.includes('different vault') ? e.message : PAIRING_ERROR_TEXT[e.code]) : 'This isn\'t a valid linking code.');
    }
  };

  useEffect(() => {
    if (p.offer && !handled.current) {
      handled.current = true;
      accept(p.offer);
    }
  }, [p.offer]);
  useEffect(() => {
    if (!ctx) return;
    const t = setInterval(() => setLeft(Number(ctx.offer.expiry - nowS())), 1000);
    return () => clearInterval(t);
  }, [ctx]);
  useEffect(() => {
    if (!resp) return;
    const t = setInterval(() => setFrame((f) => (f + 1) % resp.frames.length), 650);
    return () => clearInterval(t);
  }, [resp]);

  // 1) Permission explanation first — no OS prompt until the user asks for it.
  if (!ctx && !resp && !p.offer && (!perm?.granted || !explained)) {
    return (
      <Screen title="Scan linking code" kicker="YOUR NEW DEVICE">
        <Section label="WHY WE NEED THE CAMERA" n="01">
          <T role="body">Omega Wallet uses the camera only on this screen, only to read the code shown on your other device.</T>
          <Row label="What it sees" value="Read on this phone, never saved or uploaded" mono={false} />
          <Row label="When" value="Only on this screen" mono={false} />
          <Row label="Without it" value="Paste the code text instead (below)" mono={false} last />
        </Section>
        {perm && !perm.granted && !perm.canAskAgain ? (
          <>
            <Note tone="dotted" title="Camera access is off">You declined earlier. You can turn it on in Settings, or paste the code below.</Note>
            <Btn kind="secondary" label="Open Settings" onPress={() => Linking.openSettings()} />
          </>
        ) : (
          <Btn
            label={perm?.granted ? 'Start scanning' : 'Continue to camera permission'}
            hint={Platform.OS === 'web' ? 'Web preview: camera scanning needs a real device.' : 'Your phone will now ask for camera access.'}
            onPress={async () => {
              setExplained(true);
              if (!perm?.granted) await requestPerm();
            }}
          />
        )}
        <Section label="OR PASTE THE CODE" n="02">
          <Field label="LINKING CODE TEXT" placeholder="omega-pair:v1?…" value={manual} onChangeText={setManual} />
          <Btn kind="secondary" label="Use pasted code" disabled={!manual} onPress={() => accept(manual)} />
        </Section>
        {err ? <Note tone="signal" title="Can't use this">{err}</Note> : null}
      </Screen>
    );
  }

  // 2) Camera
  if (!ctx && !resp && perm?.granted && explained && Platform.OS !== 'web') {
    return (
      <Screen title="Scan linking code" kicker="POINT AT YOUR OTHER DEVICE" scroll={false}>
        <View style={{ aspectRatio: 1, borderRadius: 24, overflow: 'hidden', boxShadow: `0 0 0 1px ${c.ruleStrong}, 0 18px 40px -20px rgba(0,0,0,0.35)` } as object}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={(r) => {
              if (handled.current) return;
              handled.current = true;
              accept(r.data);
              setTimeout(() => (handled.current = false), 1500);
            }}
          />
        </View>
        {err ? <Note tone="signal" title="Can't use this">{err}</Note> : <T role="bodySm" muted>Nothing is saved. Only an Omega linking code works here.</T>}
      </Screen>
    );
  }

  // 3) Context + key generation
  if (ctx && !resp) {
    const expired = left <= 0;
    return (
      <Screen title="Link this device" kicker="CHECK BEFORE YOU CONTINUE">
        {p.offer ? <Note tone="signal" title="Opened from a link">Only continue if you started this on your own device just now.</Note> : null}
        <Stamp tone={expired ? 'dotted' : 'outline'}>{expired ? 'EXPIRED' : `EXPIRES ${formatCountdown(left)}`}</Stamp>
        <Row label="Network" value={`${ctx.chainName} · ${ctx.offer.chainId}`} />
        <AddressBlock label="VAULT" address={ctx.vault} />
        <Row label="Device approving it" value={`key starts ${ctx.offer.approverKeyPrefix.slice(0, 8)}…`} last />
        {ctx.warnings.map((w, i) => (
          <Note key={i} tone="dotted">
            {w}
          </Note>
        ))}
        {hasKey ? (
          <Note tone="signal" title="This phone already has a key">Linking makes a new key. Erase local data first, or replace the key from Devices.</Note>
        ) : (
          <>
            <Field label="NAME FOR THIS DEVICE (SHOWN ON THE OTHER SCREEN)" value={label} onChangeText={setLabel} maxLength={64} autoCapitalize="sentences" />
            <Field label="PASSPHRASE FOR THIS DEVICE'S KEY (AT LEAST 10 CHARACTERS)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
            <Btn
              label={busy ? 'Creating key…' : 'Create key and show code'}
              disabled={busy || expired || pass.length < 10 || !label.trim()}
              onPress={() => {
                setBusy(true);
                setTimeout(async () => {
                  try {
                    const r = respondToOffer(ctx.offer, label.trim(), { passphrase: pass });
                    await storeDeviceContainer(r.container, { requireBiometrics: false });
                    r.container.fill(0);
                    const now = Date.now();
                    setState((s) => ({ vault: { deviceKeyHash: r.keyHash, deviceLabel: label.trim(), createdAt: now, kdf: 'Argon2id 19 MiB t=2', recoveryDelayDays: 7, address: ctx.vault, chainId: ctx.offer.chainId }, devices: [...s.devices, { keyHash: r.keyHash, label: label.trim(), addedAt: now, status: 'enroll-prepared', thisDevice: true }] }));
                    session.unlock(now);
                    setState({ locked: false }, false);
                    completeMissionStep('secure-device-key', 'create-key', 'local_state');
                    setPass('');
                    setResp({ sas: r.sas, fingerprint: r.fingerprint, frames: r.frames, text: r.text, keyHash: r.keyHash });
                  } catch (e) {
                    recordError(e);
                    setErr(e instanceof PairingError ? PAIRING_ERROR_TEXT[e.code] : e instanceof Error ? e.message : 'Failed.');
                  } finally {
                    setBusy(false);
                  }
                }, 50);
              }}
            />
          </>
        )}
        {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
      </Screen>
    );
  }

  // 4) SAS + response frames
  if (resp) {
    return (
      <Screen title="Compare the code" kicker="SHOW THIS TO YOUR OTHER DEVICE">
        <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[5], alignItems: 'center', gap: space[2] } as object}>
          <T role="micro" muted>
            YOUR OTHER DEVICE MUST SHOW THE SAME CODE
          </T>
          <T role="display" style={{ fontVariant: ['tabular-nums'], fontWeight: '700', letterSpacing: 6 }}>
            {resp.sas}
          </T>
          <T role="micro" muted>
            AND THE SAME KEY FINGERPRINT
          </T>
          <T role="data" style={{ fontWeight: '600', letterSpacing: 1 }} accessibilityLabel={`Key fingerprint ${resp.fingerprint.split('').join(' ')}`}>
            {resp.fingerprint}
          </T>
        </View>
        <Qr value={resp.frames[frame]!} label={`Code part ${frame + 1} of ${resp.frames.length}`} size={240} />
        <T role="micro" muted style={{ textAlign: 'center' }}>
          PART {frame + 1} / {resp.frames.length} · NO SECRETS INSIDE
        </T>
        <Section label="NO CAMERA ON THE OTHER DEVICE?" n="01">
          <T role="bodySm">Copy the answer and paste it on your other device, for example the Omega website (app.omegavault.tech). It holds only this phone's public key and a proof that the phone has the matching key. No secrets.</T>
          <Btn
            kind="secondary"
            label={copied ? 'Answer copied' : 'Copy answer'}
            onPress={async () => {
              await Clipboard.setStringAsync(resp.text);
              setCopied(true);
            }}
          />
        </Section>
        <Note tone="dotted">Your other device approves this phone and sends the approval to your vault. It only does that after you check that both screens show the same code and fingerprint. This phone sends nothing and can't approve anything until the vault lists it.</Note>
        <Section label="AFTER YOUR OTHER DEVICE APPROVES" n="02">
          <Btn
            label={link.state === 'checking' ? 'Checking…' : link.state === 'linked' ? 'Linked' : 'Check if linked'}
            disabled={link.state === 'checking' || link.state === 'linked' || !ctx}
            hint="Asks your vault on the blockchain whether it lists this phone's key. Read only, nothing is sent."
            onPress={async () => {
              if (!ctx) return;
              setLink({ state: 'checking' });
              try {
                const r = await readIsDeviceActive(ctx.offer.chainId, ctx.vault, resp.keyHash);
                if (r.active) {
                  setState((s) => ({ devices: markDeviceLinked(s.devices, resp.keyHash) }));
                  setLink({ state: 'linked', note: `Checked at block ${r.block.toString()} via ${r.provider}.` });
                } else setLink({ state: 'not-yet', note: `Checked at block ${r.block.toString()}.` });
              } catch (e) {
                recordError(e);
                setLink({ state: 'error' });
              }
            }}
          />
          {link.state === 'linked' ? <Note title="This phone is linked">Your vault lists this phone's key. {link.note}</Note> : null}
          {link.state === 'linked' ? <Btn kind="secondary" label="Open the vault on this phone" onPress={() => router.replace('/vault/manage')} /> : null}
          {link.state === 'not-yet' ? <Note tone="dotted" title="Not linked yet">Your vault doesn't list this phone yet. Finish approving on your other device, wait for it to be confirmed, then check again. {link.note}</Note> : null}
          {link.state === 'error' ? <Note tone="signal" title="Couldn't check">The network didn't answer. Try again in a moment.</Note> : null}
        </Section>
        <Btn kind="secondary" label="Done" onPress={() => router.replace('/')} />
      </Screen>
    );
  }

  return (
    <Screen title="Scan linking code" kicker="WEB PREVIEW">
      <Note tone="dotted">Camera scanning needs a real device. Paste the code instead.</Note>
      <Btn kind="secondary" label="Back" onPress={() => setExplained(false)} />
    </Screen>
  );
}
