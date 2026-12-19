import { useRef, useState } from 'react';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { Qr } from '../../src/ui/Qr';
import { RECOVERY_LOSS_WARNING, RECOVERY_KDF_DEFAULT, toBase64Url } from '@omega/crypto';
import { completeMissionStep, recordError, setState, useApp } from '../../src/state/store';
import { BACKUP_CHECK_TEXT, createRecovery, generateRecoveryPassphrase, verifyBackup } from '../../src/lib/vaultSetup';
import { storeRecoveryReference } from '../../src/platform/secureKeys';
import { PHONE_VAULT_CHAIN } from '../../src/vault/phoneVault';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { useTheme, space } from '../../src/theme';
import { AvailabilityTag, Btn, Choice, Field, Note, Row, Screen, Section, Stamp, T } from '../../src/ui';

type Step = 'intro' | 'passphrase' | 'kit' | 'verify' | 'done';
const fp = (h: string) => `${h.slice(0, 10)}…${h.slice(-8)}`;

export default function Recovery() {
  useSecretScreen('recovery');
  const { c } = useTheme();
  const router = useRouter();
  const recovery = useApp((s) => s.recovery);
  const [step, setStep] = useState<Step>(recovery ? 'verify' : 'intro');
  const [source, setSource] = useState<'generated' | 'own'>('generated');
  const [generated] = useState(() => (recovery ? '' : generateRecoveryPassphrase()));
  const [own, setOwn] = useState('');
  const [written, setWritten] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [verifyPass, setVerifyPass] = useState('');
  const [result, setResult] = useState<string | null>(null);
  // The encrypted kit stays in memory for this screen only (to show its QR and to verify it). Never persisted.
  const kit = useRef<Uint8Array | null>(null);
  const passphrase = source === 'generated' ? generated : own;

  return (
    <Screen title="Recovery kit" kicker="YOUR BACKUP IF YOU LOSE THIS PHONE" right={<AvailabilityTag state={phoneAvailability('vault-recovery')} />}>
      {step === 'intro' ? (
        <>
          <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[4], gap: space[2] } as object}>
            <Stamp tone="inverse">READ THIS</Stamp>
            <T role="heading">{RECOVERY_LOSS_WARNING}</T>
          </View>
          <Section label="WHAT YOU WILL MAKE" n="01">
            <Row label="Recovery key" value="A brand-new key (ML-DSA-65)" sub="Separate from this phone's key and from any wallet phrase" />
            <Row label="Kit" value="Locked file or printed code" sub="Slow to unlock on purpose, so guessing is hard (Argon2id 256 MiB, t=4)" />
            <Row label="Passphrase" value="Written separately, on paper" sub="Never stored by Omega Wallet, never in a code or link" last />
          </Section>
          <Section label="HOW RECOVERY WORKS" n="02">
            <Row label="Start" value="From your kit, on the Omega website or on this phone" mono={false} sub="Your kit names a new device key for the vault" />
            <Row label="Waiting time" value="Set in your vault (for example 7 days)" mono={false} sub="Any device you still have can cancel a recovery you didn't start" />
            <Row label="Finish" value="After the waiting time" mono={false} sub="The new device takes over; older devices stop working" last />
          </Section>
          <Note tone="dotted">Starting, cancelling and finishing a recovery work on the Omega website (app.omegavault.tech) and in this app: Recover a vault starts one from your kit, and your vault screen shows the countdown, cancel and finish. Making and checking a kit works here too.</Note>
          <Btn kind="secondary" label="Recover a vault with my kit" onPress={() => router.push('/vault/recover')} />
          <Note tone="dotted" title="Tip">If you can, make the kit on a second device or offline. Keep the kit and the passphrase in different places. Making it on this phone can take 1–2 minutes.</Note>
          <Btn label="Choose passphrase" onPress={() => setStep('passphrase')} />
        </>
      ) : null}

      {step === 'passphrase' ? (
        <>
          <Choice label="Passphrase source" value={source} options={[{ key: 'generated', label: 'Generated' }, { key: 'own', label: 'My own' }]} onChange={setSource} />
          {source === 'generated' ? (
            <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[4], gap: space[2] } as object}>
              <T role="micro" muted>
                SHOWN ONCE · 125 BITS · WRITE IT ON PAPER
              </T>
              {generated.split('-').map((g, i) => (
                <T key={i} role="dataLg" style={{ fontSize: 22, letterSpacing: 4 }} selectable={false}>
                  {String(i + 1).padStart(2, '0')}  {g}
                </T>
              ))}
            </View>
          ) : (
            <Field label="RECOVERY PASSPHRASE (AT LEAST 16 CHARACTERS)" value={own} onChangeText={setOwn} secureTextEntry autoComplete="off" importantForAutofill="no" error={own.length > 0 && [...own.normalize('NFKC')].length < 16 ? 'Too short.' : null} />
          )}
          <Btn kind={written ? 'primary' : 'secondary'} label={written ? 'Written down' : 'I have written it down'} onPress={() => setWritten(true)} />
          {err ? <Note tone="signal" title="Not created">{err}</Note> : null}
          <Btn
            label={busy ? 'Creating kit… (can take 1–2 min)' : 'Create recovery kit'}
            disabled={!written || busy || [...passphrase.normalize('NFKC')].length < 16}
            hint={`Argon2id ${RECOVERY_KDF_DEFAULT.kind === 'argon2id' ? RECOVERY_KDF_DEFAULT.mKiB / 1024 : 0} MiB. Nothing is sent.`}
            onPress={() => {
              setBusy(true);
              setErr(null);
              setTimeout(async () => {
                try {
                  const k = createRecovery({ passphrase, chainId: PHONE_VAULT_CHAIN });
                  kit.current = k.container;
                  await storeRecoveryReference(k.recoveryKeyHash);
                  setState({ recovery: { keyHash: k.recoveryKeyHash, createdAt: Date.now() } });
                  completeMissionStep('secure-device-key', 'backup', 'local_state');
                  setStep('kit');
                } catch (e) {
                  recordError(e);
                  setErr(e instanceof Error ? e.message : 'Could not create the kit.');
                } finally {
                  setBusy(false);
                }
              }, 50);
            }}
          />
        </>
      ) : null}

      {step === 'kit' && kit.current ? (
        <>
          <T role="bodySm">Save this locked kit somewhere other than this phone: print it, or take a photo with a device you keep offline. It's useless without your passphrase, which isn't inside it.</T>
          <Qr value={`omgk:${toBase64Url(kit.current)}`} label="Encrypted recovery kit code" />
          <T role="micro" muted style={{ textAlign: 'center' }}>
            LOCKED KIT · USELESS WITHOUT YOUR PASSPHRASE
          </T>
          <Row label="Recovery key fingerprint" value={fp(recovery?.keyHash ?? '')} sub="Safe to show. Your vault uses this to recognise the key." last />
          <Btn label="Check the kit now" hint="Makes sure the kit and passphrase work, without showing the key." onPress={() => setStep('verify')} />
        </>
      ) : null}

      {step === 'verify' ? (
        <>
          <Section label="CHECK IT WORKS" n="02">
            <T role="bodySm">Type your recovery passphrase. Omega Wallet opens the kit for a moment, checks it's the right key, then wipes it. Nothing is signed or sent.</T>
            {!kit.current ? <Note tone="dotted">The kit is gone from this screen (we never save it). To check a printed kit you'd scan it with the camera on a real phone. Here you can check it right after creating it.</Note> : null}
            <Field label="RECOVERY PASSPHRASE" value={verifyPass} onChangeText={setVerifyPass} secureTextEntry autoComplete="off" importantForAutofill="no" />
            <Btn
              label={busy ? 'Checking… (can take 1–2 min)' : 'Check'}
              disabled={busy || !kit.current || !recovery || verifyPass.length === 0}
              onPress={() => {
                setBusy(true);
                setTimeout(() => {
                  const r = verifyBackup(kit.current!, verifyPass, recovery!.keyHash as `0x${string}`);
                  setVerifyPass('');
                  setBusy(false);
                  if (r.ok) {
                    setState((s) => ({ recovery: s.recovery ? { ...s.recovery, verifiedAt: Date.now() } : null }));
                    completeMissionStep('secure-device-key', 'verify-backup', 'local_state');
                    kit.current?.fill(0);
                    kit.current = null;
                    setResult('MATCH');
                    setStep('done');
                  } else setResult(BACKUP_CHECK_TEXT[r.reason]);
                }, 50);
              }}
            />
            {result && result !== 'MATCH' ? <Note tone="signal" title="Doesn't match">{result}</Note> : null}
          </Section>
        </>
      ) : null}

      {step === 'done' ? (
        <View style={{ gap: space[3] }}>
          <View style={{ backgroundColor: c.inverse, borderRadius: 20, padding: space[4], gap: space[1] }}>
            <T role="micro" color={c.onInverse}>
              BACKUP CHECKED ON THIS PHONE
            </T>
            <T role="heading" color={c.onInverse}>
              Your kit and passphrase work (key {fp(recovery?.keyHash ?? '')})
            </T>
          </View>
          <T role="bodySm" muted>
            This checked the kit against this phone's record. The Omega website checks a kit against your vault on the blockchain before it starts a recovery.
          </T>
          <Btn label="Done" onPress={() => router.back()} />
        </View>
      ) : null}
    </Screen>
  );
}
