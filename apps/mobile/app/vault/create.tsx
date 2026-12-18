import { useEffect, useMemo, useState } from 'react';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { getFeature } from '@omega/domain';
import { omegaDeployment } from '@omega/chain';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { passphraseMeetsPolicy, ROLE_DEVICE } from '@omega/crypto';
import { completeMissionStep, recordError, session, setState, useApp } from '../../src/state/store';
import { buildVaultCreationReview, createDeviceKey, MOBILE_DEVICE_KDF } from '../../src/lib/vaultSetup';
import { storeDeviceContainer } from '../../src/platform/secureKeys';
import { biometricStatus, type BiometricStatus } from '../../src/platform/biometrics';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { space } from '../../src/theme';
import { AvailabilityTag, Btn, Choice, Field, Note, Row, Screen, Section, T, Toggle } from '../../src/ui';
import { Receipt } from '../../src/ui/print';

const fp = (h: string) => `${h.slice(0, 10)}…${h.slice(-8)}`;

export default function CreateVault() {
  useSecretScreen('vault-create');
  const router = useRouter();
  const vault = useApp((s) => s.vault);
  const recovery = useApp((s) => s.recovery);
  const [label, setLabel] = useState('This phone');
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [bio, setBio] = useState<BiometricStatus | null>(null);
  const [useBio, setUseBio] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [delay, setDelay] = useState<'2' | '7' | '30'>('7');
  useEffect(() => {
    biometricStatus().then(setBio).catch(() => undefined);
  }, []);

  const review = useMemo(() => {
    if (!vault || !recovery) return null;
    try {
      return buildVaultCreationReview({ chainId: 4663, deviceKeyHash: vault.deviceKeyHash as `0x${string}`, recoveryKeyHash: recovery.keyHash as `0x${string}`, recoveryDelaySeconds: BigInt(Number(delay) * 86400) });
    } catch {
      return null;
    }
  }, [vault, recovery, delay]);

  const passOk = passphraseMeetsPolicy(ROLE_DEVICE, pass);
  const labelOk = new TextEncoder().encode(label).length <= 64 && label.trim().length > 0;

  if (vault) {
    return (
      <Screen title="Vault setup" kicker="KEY · BACKUP · VAULT">
        <Section label="KEY ON THIS PHONE" n="01" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />}>
          <Row label="Key type" value="ML-DSA-65 (FIPS 204)" />
          <Row label="Key fingerprint" value={fp(vault.deviceKeyHash)} />
          <Row label="Name" value={vault.deviceLabel} />
          <Row label="Encryption" value={`OMGK v1 · ${vault.kdf}`} />
          <Row label="Created" value={new Date(vault.createdAt).toISOString().slice(0, 16).replace('T', ' ')} last />
        </Section>
        <Section label="BACKUP KEY" n="02">
          {recovery ? <Row label="Recovery key fingerprint" value={fp(recovery.keyHash)} sub={recovery.verifiedAt ? 'Backup checked' : 'Backup NOT checked yet'} last /> : <Note tone="signal" title="You need this before you can have a vault">Make a separate recovery key. It's the only way back in if you lose every device.</Note>}
          <Btn kind={recovery ? 'secondary' : 'primary'} label={recovery ? 'Check recovery kit' : 'Create recovery kit'} onPress={() => router.push('/vault/recovery')} />
        </Section>
        <Section label="YOUR VAULT" n="03" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />}>
          <T role="micro" muted>
            HOW LONG A RECOVERY WAITS (SO YOU CAN STOP ONE YOU DIDN'T START)
          </T>
          <Choice label="Recovery delay" value={delay} options={[{ key: '2', label: '2 days' }, { key: '7', label: '7 days' }, { key: '30', label: '30 days' }]} onChange={setDelay} />
          {review ? (
            <Receipt
              title="Create vault"
              state="review"
              rows={[
                { label: 'Network', value: 'Robinhood Chain · 4663' },
                { label: 'Vault maker (factory)', value: omegaDeployment(4663, 'vaultFactory') ?? 'Not found in the deployments list' },
                { label: 'Phone key fingerprint', value: fp(review.deviceKeyHash) },
                { label: 'Recovery key fingerprint', value: fp(review.recoveryKeyHash) },
                { label: 'Recovery delay', value: `${delay} days (${review.recoveryDelaySeconds.toString()} s)` },
                { label: 'Salt', value: fp(review.userSalt) },
                { label: 'Can anyone change it?', value: 'No (no admin, no upgrades)' },
              ]}
              footer="PREPARED ON THIS PHONE · NOT SENT"
            >
              {review.blockers.map((b) => (
                <T key={b} role="bodySm" muted>
                  {b}
                </T>
              ))}
            </Receipt>
          ) : (
            <Note tone="dotted">You'll see the vault details once you've made a recovery key.</Note>
          )}
          <Btn kind="secondary" label="Create vault" disabled hint="Coming soon on the phone. Vaults are live on the Omega website, where you create one in your own wallet." />
        </Section>
      </Screen>
    );
  }

  return (
    <Screen title="Create vault key" kicker="STEP 1 OF 3 · KEY ON THIS PHONE">
      <Note title="What happens">
        This phone makes a new key that only you control (type: ML-DSA-65, designed to resist future quantum computers). Only a locked copy is saved, in your phone's secure storage. Nothing is sent anywhere, and no vault is created yet.
      </Note>
      <Note tone="dotted" title="Good to know">
        Your phone's secure storage protects the saved key, but it can't do this kind of signing itself. So the key is opened in the app for a moment when you approve something, then wiped (as best we can). Face or fingerprint only unlocks this phone's copy.
      </Note>
      <Field label="NAME THIS PHONE (SHOWN WHEN LINKING DEVICES)" value={label} onChangeText={setLabel} maxLength={64} error={labelOk ? null : 'Use 1 to 64 characters.'} autoCapitalize="sentences" />
      <Field label="PASSPHRASE (AT LEAST 10 CHARACTERS)" value={pass} onChangeText={setPass} secureTextEntry textContentType="newPassword" autoComplete="off" importantForAutofill="no" error={pass.length > 0 && !passOk ? 'Too short.' : null} />
      <Field label="REPEAT PASSPHRASE" value={pass2} onChangeText={setPass2} secureTextEntry autoComplete="off" importantForAutofill="no" error={pass2.length > 0 && pass2 !== pass ? 'Doesn\'t match.' : null} />
      {bio?.available ? <Toggle label={`Also require ${bio.label.toLowerCase()}`} hint="Your phone asks for it before opening the key. You still need your passphrase." value={useBio} onChange={setUseBio} /> : <T role="bodySm" muted>{bio?.reason ?? ''}</T>}
      <Row label="Key derivation" value={`Argon2id ${MOBILE_DEVICE_KDF.kind === 'argon2id' ? `${Math.round(MOBILE_DEVICE_KDF.mKiB / 1024)} MiB, t=${MOBILE_DEVICE_KDF.t}` : ''}`} sub="Makes guessing your passphrase slow" last />
      {err ? <Note tone="signal" title="Couldn't create the key">{err}</Note> : null}
      <Btn
        label={busy ? 'Creating your key…' : 'Create my key'}
        hint="Takes a few seconds on this phone."
        disabled={busy || !passOk || pass !== pass2 || !labelOk}
        onPress={() => {
          setBusy(true);
          setErr(null);
          setTimeout(async () => {
            try {
              const r = createDeviceKey({ passphrase: pass, chainId: 46630 });
              await storeDeviceContainer(r.container, { requireBiometrics: useBio });
              r.container.fill(0);
              const now = Date.now();
              setState((s) => ({
                vault: { deviceKeyHash: r.keyHash, deviceLabel: label.trim(), createdAt: now, kdf: 'Argon2id 19 MiB t=2', recoveryDelayDays: 7 },
                devices: [...s.devices.filter((d) => !d.thisDevice), { keyHash: r.keyHash, label: label.trim(), addedAt: now, status: 'active-local', thisDevice: true }],
                prefs: { ...s.prefs, biometrics: useBio },
              }));
              session.unlock(now);
              setState({ locked: false }, false);
              completeMissionStep('secure-device-key', 'create-key', 'local_state');
              setPass('');
              setPass2('');
              router.replace('/vault/recovery');
            } catch (e) {
              recordError(e);
              setErr(e instanceof Error ? e.message : 'Key generation failed.');
            } finally {
              setBusy(false);
            }
          }, 50);
        }}
      />
      <View style={{ height: space[4] }} />
    </Screen>
  );
}
