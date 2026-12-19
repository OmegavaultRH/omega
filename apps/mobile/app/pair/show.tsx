/**
 * Device A (existing): shows the QR-OFFER, counts down, receives the RESPONSE (camera scan of animated frames on a
 * real device), verifies the proof of possession, shows the SAS, and only after the user confirms that both screens
 * show the same code builds the ENROLL_DEVICE action. With a linked vault (this phone's key active on it), the user types
 * the code, this phone's key signs ENROLL_DEVICE and the built-in wallet sends it after the review (src/lib/vaultPhone.ts).
 * Without one, the demo vault shows the flow and nothing is signed or sent.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { Platform, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { PairingError, vaultAuthDigest, type VaultAction, type VerifiedPairing } from '@omega/crypto';
import { useApp } from '../../src/state/store';
import { DEMO_ADDR } from '../../src/lib/demoAddresses';
import { formatCountdown, PairingApprover, PAIRING_ERROR_TEXT, respondToOffer } from '../../src/lib/pairingFlow';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { useTheme, space } from '../../src/theme';
import { AvailabilityTag, Btn, DemoStamp, Hatch, Note, Row, Screen, Stamp, T } from '../../src/ui';
import { Receipt } from '../../src/ui/print';
import { Qr } from '../../src/ui/Qr';
import { buildPhoneEnrollTx, checkPhoneEnrollTx, fpKey, PHONE_NO_FEE } from '../../src/lib/vaultPhone';
import { phoneSigner, readVaultNow, useLinkedVault } from '../../src/vault/phoneVault';
import { VaultStepsReview, type PhoneVaultStep } from '../../src/ui/vaultReview';
import { Field } from '../../src/ui';

const DEMO_VAULT = DEMO_ADDR.vault.toLowerCase() as `0x${string}`;
const DEMO_A_KEY = `0x${'5e'.repeat(32)}` as const;
const nowS = () => BigInt(Math.floor(Date.now() / 1000));
const fp = (h: string) => `${h.slice(0, 10)}…${h.slice(-8)}`;

export default function PairShow() {
  useSecretScreen('pair-show');
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ demo?: string }>();
  const mode = useApp((s) => s.mode);
  const vault = useApp((s) => s.vault);
  const isDemo = mode === 'demo' || p.demo === '1';
  const linked = useLinkedVault();
  const real = !isDemo && linked && linked.chainId === 4663 ? linked : null;
  const vaultAddr = real?.address ?? DEMO_VAULT;
  const approverKey = real?.keyHash ?? (vault?.deviceKeyHash as `0x${string}` | undefined) ?? DEMO_A_KEY;
  const approver = useMemo(() => new PairingApprover({ chainId: 4663, vault: vaultAddr, approverKeyHash: approverKey }), [approverKey, vaultAddr]);
  const from = useApp((s) => (s.wallet?.selected ?? null) as `0x${string}` | null);
  const [typed, setTyped] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [realStep, setRealStep] = useState<PhoneVaultStep | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [left, setLeft] = useState(300);
  const [verified, setVerified] = useState<VerifiedPairing | null>(null);
  const [action, setAction] = useState<VaultAction | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const started = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [seen, setSeen] = useState<{ got: number; total: number }>({ got: 0, total: 0 });
  const [perm, requestPerm] = useCameraPermissions();

  const onFrame = (data: string) => {
    if (!data.trim().startsWith('omega-pairresp:')) return; // ignore anything that is not a response frame (never acted on)
    try {
      const v = approver.addFrame(data, nowS());
      setSeen(approver.progress());
      if (v) {
        setVerified(v);
        setScanning(false);
      }
    } catch (e) {
      setScanning(false);
      setErr(e instanceof PairingError ? PAIRING_ERROR_TEXT[e.code] : String(e));
    }
  };

  useEffect(() => {
    if ((!isDemo && !real) || started.current) return;
    started.current = true;
    setQr(approver.start(nowS()).qr);
  }, [isDemo, real, approver]);
  useEffect(() => {
    const t = setInterval(() => setLeft(approver.secondsLeft(nowS())), 1000);
    return () => clearInterval(t);
  }, [approver]);

  if (!isDemo && !real) {
    return (
      <Screen title="Show linking code" kicker="THE DEVICE YOU ALREADY USE">
        <AvailabilityTag state={phoneAvailability('device-authorization')} />
        <Note tone="dotted" title="No vault on this phone yet">This phone approves new devices once it is linked to your vault itself (Link this phone), or after it recovered one. You can also show the linking code on the Omega website (app.omegavault.tech), or try it here with the demo vault.</Note>
        <Btn label="Use demo vault" onPress={() => router.replace('/pair/show?demo=1')} />
      </Screen>
    );
  }

  const expired = left <= 0 && !action;
  return (
    <Screen title={verified ? 'Compare the code' : 'Linking code'} kicker="THE DEVICE YOU ALREADY USE" right={real ? <AvailabilityTag state={phoneAvailability('device-authorization')} /> : <DemoStamp />}>
      <View style={{ gap: space[2] }}>
        <View style={{ gap: 2 }}>
          <T role="micro" muted>
            {real ? `VAULT ${fpKey(real.address)}` : 'VAULT Ω-01 (DEMO)'} · ROBINHOOD CHAIN 4663
          </T>
          <T role="data">this device {fp(approverKey)}</T>
        </View>
        <Stamp tone={expired ? 'dotted' : 'outline'} style={{ alignSelf: 'flex-start' }}>{expired ? 'EXPIRED' : `EXPIRES IN ${formatCountdown(left)}`}</Stamp>
      </View>
      <View style={{ height: 8, borderRadius: 4, overflow: 'hidden', backgroundColor: c.paperSunk, flexDirection: 'row' }}>
        <View style={{ width: `${Math.max(0, (left / 300) * 100)}%`, overflow: 'hidden' }}>
          <Hatch width={400} height={8} spacing={5} />
        </View>
      </View>

      {!verified && qr && !expired ? (
        <>
          <Qr value={qr} label="Pairing offer code" size={240} />
          <Row label="Code contains" value="Which vault and network, a one-time session number, an expiry time, and the start of this device's key fingerprint" mono={false} />
          <Row label="Code never contains" value="Keys, passphrases or recovery info" mono={false} last />
          <Note>On the new device, tap Link a device → Scan. Then point this phone's camera at the moving code it shows. Both screens will show the same 6-digit code.</Note>
          {scanning && Platform.OS !== 'web' && perm?.granted ? (
            <View style={{ gap: space[2] }}>
              <View style={{ aspectRatio: 1, borderRadius: 24, overflow: 'hidden', boxShadow: `0 0 0 1px ${c.ruleStrong}` } as object}>
                <CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={(r) => onFrame(r.data)} />
              </View>
              <T role="micro" muted>
                {seen.total ? `FRAMES ${seen.got} / ${seen.total}` : 'WAITING FOR THE FIRST FRAME'}
              </T>
            </View>
          ) : (
            <Btn
              label="Scan the new device's code"
              hint={Platform.OS === 'web' ? 'Web preview: camera scanning needs a real device.' : 'The camera is used only on this screen, to read the code. Nothing is saved.'}
              disabled={Platform.OS === 'web'}
              onPress={async () => {
                if (!perm?.granted) {
                  const r = await requestPerm();
                  if (!r.granted) return setErr('Camera access is needed to read the new device\'s code. You can enable it in Settings.');
                }
                setScanning(true);
              }}
            />
          )}
          {real ? null : <Btn
            kind="secondary"
            label="Test: answer from this phone"
            hint="Pretends to be the new device here, so you can try it without a second device."
            onPress={() => {
              try {
                const b = respondToOffer(approver.offer!, 'Test device (same phone)', { passphrase: 'local-test-only-passphrase', kdf: { kind: 'argon2id', mKiB: 64, t: 1, p: 1 }, allowWeakKdf: true });
                b.container.fill(0);
                let v: VerifiedPairing | null = null;
                for (const f of b.frames) v = approver.addFrame(f, nowS());
                setVerified(v);
              } catch (e) {
                setErr(e instanceof PairingError ? PAIRING_ERROR_TEXT[e.code] : String(e));
              }
            }}
          />}
        </>
      ) : null}

      {expired ? (
        <>
          <Note tone="dotted" title="Expired">This code can't be used any more. Codes last five minutes and work once.</Note>
          <Btn label="Start again" onPress={() => { setSeen({ got: 0, total: 0 }); setErr(null); setVerified(null); setAction(null); setQr(approver.start(nowS()).qr); setLeft(300); }} />
        </>
      ) : null}

      {verified && !action ? (
        <>
          <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[5], alignItems: 'center', gap: space[2] } as object}>
            <T role="micro" muted>
              SAME CODE ON BOTH SCREENS?
            </T>
            <T role="display" style={{ fontVariant: ['tabular-nums'], fontWeight: '700', letterSpacing: 6 }} accessibilityLabel={`Code ${verified.sas.split('').join(' ')}`}>
              {verified.sas}
            </T>
            <T role="micro" muted>
              AND THE SAME KEY FINGERPRINT
            </T>
            <T role="data" style={{ fontWeight: '600', letterSpacing: 1 }} accessibilityLabel={`Key fingerprint ${verified.fingerprint.split('').join(' ')}`}>
              {verified.fingerprint}
            </T>
          </View>
          <Row label="New device" value={verified.label} />
          <Row label="Its key fingerprint" value={fp(verified.newDeviceKeyHash)} />
          <Row label="Proved it holds its key" value="Yes, we checked (ML-DSA-65)" />
          <Row label="Vault · chain" value={real ? `${real.address} · 4663` : 'Vault Ω-01 (demo) · 4663'} last />
          <Note tone="signal" title="If the code or fingerprint differs, stop">Check both the 6-digit code and the key fingerprint. If either is different, the answer didn't come from the device in your hand. Cancel.</Note>
          {real && !realStep ? (
            <>
              <Field label="TYPE THE 6-DIGIT CODE SHOWN ON THE NEW DEVICE" value={typed} onChangeText={setTyped} keyboardType="number-pad" autoComplete="off" />
              <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
              <Btn
                label="They match — sign on this phone and review"
                busy={busy}
                disabled={busy || expired || !typed.trim() || pass.length === 0}
                onPress={async () => {
                  setErr(null);
                  const pw = pass;
                  setPass('');
                  setBusy(true);
                  try {
                    const st = await readVaultNow(real.address, real.keyHash);
                    if (!st.phoneActive) throw new Error('This phone’s key is not active on the vault, so it can’t approve a device.');
                    const a = approver.approve({ sasConfirmed: true, typedCode: typed, nonce: st.nonce, nowSeconds: nowS() });
                    const tx = buildPhoneEnrollTx(4663, real.address, a, await phoneSigner({ chainId: 4663, vault: real.address }, pw)(a), { publicKey: verified.response.publicKey, possessionSignature: verified.response.possessionSignature });
                    setRealStep({ title: `Add device “${verified.label}”`, tx, checks: checkPhoneEnrollTx(tx, real.address, { newKeyHash: verified.newDeviceKeyHash, challengeHash: verified.challengeHash, nonce: st.nonce, signerKeyHash: real.keyHash }) });
                  } catch (e) {
                    setErr(e instanceof PairingError ? (/code you typed/.test(e.message) ? 'The code you typed is not the code this phone worked out. If the new device shows a different code, stop.' : PAIRING_ERROR_TEXT[e.code]) : e instanceof Error ? (/passphrase|decrypt|auth|tag/i.test(e.message) ? 'Wrong passphrase.' : e.message) : String(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              />
            </>
          ) : null}
          {real && realStep ? <VaultStepsReview from={from} steps={[realStep]} summary={[{ label: 'New device', value: `${verified.label} (key ${verified.fingerprint})` }, { label: 'Code compared', value: verified.sas }, { label: 'Money', value: 'none moves' }]} omegaFee={PHONE_NO_FEE.enroll} /> : null}
          {real ? null : <Btn
            label="They match — approve the new device"
            onPress={() => {
              try {
                setAction(approver.approve({ sasConfirmed: true, nonce: 7n, nowSeconds: nowS() }));
              } catch (e) {
                setErr(e instanceof PairingError ? PAIRING_ERROR_TEXT[e.code] : String(e));
              }
            }}
          />}
          <Btn kind="secondary" label="They're different — cancel" onPress={() => router.back()} />
        </>
      ) : null}

      {action && verified ? (
        <>
          <Receipt
            title="Add device"
            state="review"
            demo
            rows={[
              { label: 'Action', value: 'Add device (ENROLL_DEVICE 4)', strong: true },
              { label: 'New device', value: verified.label },
              { label: 'Code', value: verified.sas },
              { label: 'New key fingerprint', value: fp(action.dataHash) },
              { label: 'Challenge hash', value: fp(action.extra) },
              { label: 'Approved by', value: fp(action.deviceKeyHash) },
              { label: 'Nonce', value: `${action.nonce.toString()} (demo)` },
              { label: 'Expires', value: `with the session (${action.expiry.toString()})` },
              { label: 'Digest', value: fp(vaultAuthDigest({ chainId: 4663, vault: DEMO_VAULT }, action)) },
            ]}
            footer="THIS CODE IS NOW USED UP · IT CAN'T BE REUSED"
          />
          <Note tone="dotted" title="Demo: nothing is signed or sent">With a real vault, this is where you approve and send. Link this phone to your vault to approve real devices from here.</Note>
          <Btn
            kind="secondary"
            label="Done"
            hint="Demo devices aren't added to your device list."
            onPress={() => router.back()}
          />
        </>
      ) : null}
      {err ? <Note tone="signal" title="Linking stopped">{err}</Note> : null}
    </Screen>
  );
}
