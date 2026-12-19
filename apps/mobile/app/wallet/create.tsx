import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { getFeature } from '@omega/domain';
import { useApp } from '../../src/state/store';
import { createWallet, markBackedUp, WALLET_KDF } from '../../src/wallet/service';
import { space } from '../../src/theme';
import { AvailabilityTag, Btn, Card, Choice, ListItem, Note, Rise, Screen, T } from '../../src/ui';
import { BackupFlow, PasswordForm, Working } from '../../src/ui/walletKit';

type Step = 'intro' | 'password' | 'working' | 'backup' | 'done';

export default function CreateWallet() {
  const router = useRouter();
  const existing = useApp((s) => s.wallet);
  const [step, setStep] = useState<Step>('intro');
  const [words, setWords] = useState<'24' | '12'>('24');
  const [err, setErr] = useState<string | null>(null);
  const [phrase, setPhrase] = useState<string | null>(null);

  if (existing && step === 'intro') {
    return (
      <Screen title="Wallet" kicker="ALREADY SET UP">
        <Note tone="dotted" title="There is already a wallet on this phone">Add more accounts to it in Wallet, or remove it first (only after you have your recovery phrase).</Note>
        <Btn label="Open Wallet" onPress={() => router.replace('/wallet')} />
      </Screen>
    );
  }

  return (
    <Screen title={step === 'backup' ? 'Back up' : 'New wallet'} kicker={step === 'intro' ? 'STEP 1 OF 3' : step === 'password' ? 'STEP 2 OF 3 · PASSWORD' : step === 'backup' ? 'STEP 3 OF 3 · RECOVERY PHRASE' : 'CREATING'} right={<AvailabilityTag state={getFeature('local-key-storage').availability} compact />}>
      {step === 'intro' ? (
        <>
          <Rise>
            <Card hero>
              <T role="heading">A wallet that lives on this phone</T>
              <View>
                <ListItem icon="key" title="Your keys, encrypted here" subtitle={`Made on this phone from a recovery phrase. Encrypted with your password (${WALLET_KDF.kind === 'argon2id' ? 'Argon2id' : 'scrypt'}) and kept in the phone's secure storage.`} />
                <ListItem icon="face" title="Face ID or fingerprint" subtitle="Your phone checks it's you before every signature." />
                <ListItem icon="shield" title="Checked before you sign" subtitle="Every transaction is tested first, with Omega's safety checks and the exact fee." />
                <ListItem icon="doc" title="One paper backup" subtitle="The recovery phrase restores it on any phone. Omega never sees it and can't recover it." last />
              </View>
            </Card>
          </Rise>
          <Rise index={1}>
            <Card>
              <T role="label">Recovery phrase length</T>
              <Choice label="Phrase length" value={words} onChange={setWords} options={[{ key: '24', label: '24 words (strongest)' }, { key: '12', label: '12 words' }]} />
            </Card>
          </Rise>
          <Btn label="Continue" size="lg" onPress={() => setStep('password')} />
          <Btn kind="quiet" label="I already have a recovery phrase" onPress={() => router.replace('/wallet/import')} />
        </>
      ) : null}

      {step === 'password' ? (
        <PasswordForm
          cta="Create wallet"
          error={err}
          onSubmit={async (pw, bio) => {
            setErr(null);
            setStep('working');
            try {
              const m = await createWallet(pw, { words: words === '24' ? 24 : 12, biometric: bio });
              setPhrase(m);
              setStep('backup');
            } catch (e) {
              setErr(e instanceof Error ? e.message : String(e));
              setStep('password');
            }
          }}
        />
      ) : null}

      {step === 'working' ? <Working title="Creating your wallet" line="Making your keys and encrypting them on this phone. This takes a few seconds." /> : null}

      {step === 'backup' && phrase ? (
        <BackupFlow
          mnemonic={phrase}
          onDone={() => {
            markBackedUp();
            setPhrase(null);
            setStep('done');
          }}
        />
      ) : null}

      {step === 'done' ? (
        <>
          <Note tone="good" title="Your wallet is ready">You can receive right away. Sends, swaps and approvals are signed here after a review.</Note>
          <Btn label="Go to Home" size="lg" onPress={() => router.replace('/')} />
        </>
      ) : null}
      {step === 'backup' ? <Btn kind="quiet" label="Back up later" onPress={() => { setPhrase(null); router.replace('/'); }} /> : null}
    </Screen>
  );
}
