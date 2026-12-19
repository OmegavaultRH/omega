import { useEffect, useState } from 'react';
import { phoneAvailability } from '../../src/lib/phoneAvailability';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { passphraseMeetsPolicy, ROLE_DEVICE } from '@omega/crypto';
import { completeMissionStep, recordError, session, setState, useApp } from '../../src/state/store';
import { createDeviceKey, MOBILE_DEVICE_KDF } from '../../src/lib/vaultSetup';
import { storeDeviceContainer } from '../../src/platform/secureKeys';
import { biometricStatus, type BiometricStatus } from '../../src/platform/biometrics';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { space } from '../../src/theme';
import { AvailabilityTag, Btn, Choice, Field, Note, Row, Screen, Section, T, Toggle } from '../../src/ui';
import { possessionDigest } from '@omega/crypto';
import { delayText, fingerprint, recoveryDelaySeconds } from '@omega/security';
import { prepareVaultCreate, type VaultBackup } from '../../src/lib/vaultCreate';
import { readClient } from '../../src/chain/reads';
import { PHONE_VAULT_CHAIN, phoneAllowsNoDelay, phonePossession, phoneVaultFactory } from '../../src/vault/phoneVault';
import { vaultWords } from '../../src/vault/words';
import type { WalletAuth } from '../../src/wallet/service';
import { AuthSheet } from '../../src/ui/walletKit';
import { DelayPick, NewWords } from '../../src/ui/vaultWordsKit';

const fp = fingerprint;

export default function CreateVault() {
  useSecretScreen('vault-create');
  const router = useRouter();
  const vault = useApp((s) => s.vault);
  const [label, setLabel] = useState('This phone');
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [bio, setBio] = useState<BiometricStatus | null>(null);
  const [useBio, setUseBio] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    biometricStatus().then(setBio).catch(() => undefined);
  }, []);

  const passOk = passphraseMeetsPolicy(ROLE_DEVICE, pass);
  const labelOk = new TextEncoder().encode(label).length <= 64 && label.trim().length > 0;

  if (vault) return <CreateVaultOnChain />;

  return (
    <Screen title="Create vault key" kicker="STEP 1 OF 2 · KEY ON THIS PHONE">
      <Note title="What happens">
        This phone makes a new key that only you control (type: ML-DSA-65, designed to resist future quantum computers). Only a locked copy is saved, in your phone's secure storage. Nothing is sent anywhere, and no vault is created yet. Next you choose the 24 words that back up your vault.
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
              const r = createDeviceKey({ passphrase: pass, chainId: PHONE_VAULT_CHAIN });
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

/**
 * Step 2 and 3: the backup words and the vault set-up. The vault's recovery key comes from 24 words: the built-in
 * wallet's own 24 words, or 24 new ones shown once and checked by typing three back. No kit file, no second passphrase.
 * This phone's key and the words both sign the set-up now; the proofs are kept (public data), so "Activate vault" on the
 * vault screen sends it with one tap whenever the wallet has ETH for the network fee.
 */
function CreateVaultOnChain() {
  const router = useRouter();
  const vault = useApp((s) => s.vault)!;
  const wallet = useApp((s) => s.wallet);
  const factory = phoneVaultFactory();
  const noneOk = phoneAllowsNoDelay(factory);
  const walletHasWords = !!wallet?.hasMnemonic;
  const [days, setDays] = useState(7);
  const [source, setSource] = useState<'wallet' | 'new'>(walletHasWords ? 'wallet' : 'new');
  const [step, setStep] = useState<'form' | 'words' | 'sign'>('form');
  const [words, setWords] = useState<string[] | null>(null);
  const [pass, setPass] = useState('');
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // New words not used are forgotten when this screen goes away.
  useEffect(
    () => () => {
      setWords(null);
      vaultWords.clear();
    },
    [],
  );

  if (vault.address) {
    return (
      <Screen title="Your vault" kicker="SET UP ON THIS PHONE" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />}>
        <Section label="KEY ON THIS PHONE" n="01">
          <Row label="Key type" value="ML-DSA-65 (FIPS 204)" />
          <Row label="Key fingerprint" value={fp(vault.deviceKeyHash)} />
          <Row label="Name" value={vault.deviceLabel} />
          <Row label="Backup" value={vault.backup === 'wallet' ? 'Your wallet’s 24 words' : vault.backup === 'words' ? '24 backup words' : vault.backup === 'kit' ? 'Recovery kit file' : 'Recovery kit or 24 words'} mono={false} />
          <Row label="Recovery wait" value={delayText(vault.recoveryDelayDays * 86_400)} mono={false} last />
        </Section>
        <Btn label="Open your vault" onPress={() => router.replace('/vault/manage')} />
      </Screen>
    );
  }
  if (!factory) {
    return (
      <Screen title="Create your vault" kicker="STEP 2 OF 2">
        <Note tone="signal">The vault factory is not deployed on this network.</Note>
      </Screen>
    );
  }

  const create = async (src: { wallet: WalletAuth } | 'pending', devicePass: string) => {
    setErr(null);
    setBusy('Reading your backup words…');
    try {
      const delay = recoveryDelaySeconds(days);
      if (delay === 0n && !noneOk) throw new Error('This vault contract needs a recovery wait of at least 2 days.');
      const recoveryKeyHash = await vaultWords.recoveryKey(PHONE_VAULT_CHAIN, src);
      setBusy('Signing the set-up on this phone…');
      const deviceKeyHash = vault.deviceKeyHash as `0x${string}`;
      const r = await prepareVaultCreate({
        rc: readClient(),
        chainId: PHONE_VAULT_CHAIN,
        factory,
        deviceKeyHash,
        delaySeconds: delay,
        recoveryKeyHash,
        signDevice: (d, challengeHash) => phonePossession(possessionDigest(d, 1, deviceKeyHash, challengeHash), devicePass),
        signRecovery: (d, challengeHash) => vaultWords.signPossession(d, challengeHash, src),
      });
      const backup: VaultBackup = src === 'pending' ? 'words' : 'wallet';
      // Both proofs are kept (public data): "Activate vault" builds the same creation again, with no words needed.
      setState((s) => ({ vault: s.vault ? { ...s.vault, address: r.predicted, chainId: PHONE_VAULT_CHAIN, backup, recoveryDelayDays: days, create: r.create } : s.vault }));
      vaultWords.clear();
      setPass('');
      router.replace('/vault/manage');
    } catch (e) {
      recordError(e);
      const m = e instanceof Error ? e.message : String(e);
      setErr(/passphrase|decrypt|auth|tag/i.test(m) && !/words/i.test(m) ? 'Wrong passphrase.' : m);
    } finally {
      setBusy(null);
    }
  };

  const passField = <Field label="DEVICE PASSPHRASE (THIS PHONE)" value={pass} onChangeText={setPass} secureTextEntry autoComplete="off" importantForAutofill="no" hint="Signs the set-up with this phone’s vault key. Never sent anywhere." />;
  const status = (
    <>
      {busy ? <Note tone="dotted">{busy}</Note> : null}
      {err ? <Note tone="signal" title="Stopped">{err}</Note> : null}
    </>
  );

  if (step === 'words' && words) {
    return (
      <Screen title="Your 24 backup words" kicker="STEP 2 OF 2 · WRITE THEM DOWN">
        <NewWords
          words={words}
          onChecked={() => {
            setWords(null);
            setStep('sign');
          }}
        />
      </Screen>
    );
  }
  if (step === 'sign') {
    return (
      <Screen title="Words checked" kicker="STEP 2 OF 2 · SIGN THE SET-UP">
        <Note>Your 24 words are checked. Now this phone's key and your words sign the vault set-up. Nothing is sent until you activate it and approve it.</Note>
        {passField}
        <Btn label="Sign the set-up" busy={!!busy} disabled={!!busy || pass.length === 0} onPress={() => void create('pending', pass)} />
        {status}
      </Screen>
    );
  }
  return (
    <Screen title="Create your vault" kicker="STEP 2 OF 2 · BACKUP AND SET-UP" right={<AvailabilityTag state={phoneAvailability('pq-vault')} />}>
      <Section label="YOUR VAULT" n="01">
        <Row label="Network" value="Robinhood Chain · 4663" mono={false} />
        <Row label="Vault maker (factory)" value={factory} />
        <Row label="Controlled by" value={`This phone’s key ${fp(vault.deviceKeyHash)}`} mono={false} sub="No admin, no upgrades" last />
      </Section>
      <Section label="RECOVERY WAIT" n="02">
        <DelayPick days={days} onDays={setDays} noneAllowed={noneOk} />
      </Section>
      <Section label="BACKUP" n="03">
        {walletHasWords ? <Choice label="Backup" value={source} options={[{ key: 'wallet', label: "My wallet's words" }, { key: 'new', label: 'New words' }]} onChange={setSource} /> : null}
        <Note tone="dotted">
          {source === 'wallet'
            ? 'Your Omega wallet’s 24 words also bring back this vault. Nothing new to write down, and no file. Keep the words safe: they open both.'
            : 'You get 24 new words to write down. They are the only way back if you lose every device. No file, no second passphrase.'}
        </Note>
        {source === 'wallet' ? passField : null}
        <Btn
          label={source === 'wallet' ? 'Sign the set-up' : 'Show my new words'}
          busy={!!busy}
          disabled={!!busy || (source === 'wallet' && pass.length === 0)}
          onPress={() => {
            setErr(null);
            if (source === 'wallet') return setAsk(true);
            setWords(vaultWords.create());
            setStep('words');
          }}
        />
      </Section>
      {status}
      <AuthSheet visible={ask} onClose={() => setAsk(false)} title="Unlock your wallet's words" cta="Use my wallet's words" action={async (auth) => void (await create({ wallet: auth }, pass))} />
    </Screen>
  );
}
