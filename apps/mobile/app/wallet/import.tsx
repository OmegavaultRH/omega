import { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useApp } from '../../src/state/store';
import { useSecretScreen } from '../../src/platform/screenCapture';
import { importWallet } from '../../src/wallet/service';
import { isBip39Word, isValidMnemonic, normalizeMnemonic, suggestWords } from '../../src/wallet/seedWallet';
import { gType, space, useTheme } from '../../src/theme';
import { Badge, Btn, Card, Choice, Field, Note, Screen, T } from '../../src/ui';
import { PasswordForm, Working } from '../../src/ui/walletKit';

export default function ImportWallet() {
  useSecretScreen('wallet-import');
  const { g } = useTheme();
  const router = useRouter();
  const existing = useApp((s) => s.wallet);
  const [kind, setKind] = useState<'mnemonic' | 'privateKey'>('mnemonic');
  const [secret, setSecret] = useState('');
  const [step, setStep] = useState<'secret' | 'password' | 'working'>('secret');
  const [err, setErr] = useState<string | null>(null);

  const words = normalizeMnemonic(secret).split(' ').filter(Boolean);
  const last = secret.endsWith(' ') ? '' : (words[words.length - 1] ?? '');
  const unknown = words.filter((w, i) => (i < words.length - 1 || secret.endsWith(' ')) && !isBip39Word(w));
  const valid = kind === 'mnemonic' ? isValidMnemonic(secret) : /^(0x)?[0-9a-fA-F]{64}$/.test(secret.trim());
  const sugg = kind === 'mnemonic' && last && !isBip39Word(last) ? suggestWords(last) : [];

  if (existing) {
    return (
      <Screen title="Import" kicker="ALREADY SET UP">
        <Note tone="dotted" title="There is already a wallet on this phone">Remove it first in Wallet (only after you have its recovery phrase).</Note>
        <Btn label="Open Wallet" onPress={() => router.replace('/wallet')} />
      </Screen>
    );
  }
  return (
    <Screen title="Import wallet" kicker={step === 'secret' ? 'STEP 1 OF 2' : 'STEP 2 OF 2 · PASSWORD'}>
      {step === 'secret' ? (
        <>
          <Choice label="What to import" value={kind} onChange={(k) => { setKind(k); setSecret(''); }} options={[{ key: 'mnemonic', label: 'Recovery phrase' }, { key: 'privateKey', label: 'Private key' }]} />
          <Card>
            <Field
              label={kind === 'mnemonic' ? '12 or 24 words, separated by spaces' : 'Private key (64 hex characters)'}
              value={secret}
              onChangeText={setSecret}
              multiline
              secureTextEntry={kind === 'privateKey'}
              style={{ minHeight: kind === 'mnemonic' ? 120 : 60, textAlignVertical: 'top' }}
              autoComplete="off"
              autoCorrect={false}
              autoCapitalize="none"
              spellCheck={false}
              importantForAutofill="no"
              // Android: a password keyboard keeps the words out of the keyboard's learning and suggestions.
              keyboardType={Platform.OS === 'android' ? 'visible-password' : 'default'}
              placeholder={kind === 'mnemonic' ? 'word word word …' : '0x…'}
            />
            {kind === 'mnemonic' ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], flexWrap: 'wrap' }}>
                <Badge tone={valid ? 'good' : words.length === 12 || words.length === 24 ? 'warn' : 'neutral'}>{valid ? 'VALID PHRASE' : `${words.length} WORDS`}</Badge>
                {unknown.length ? <Text style={[gType('label'), { color: g.bad }]}>Not in the word list: {unknown.slice(0, 3).join(', ')}</Text> : null}
              </View>
            ) : null}
            {sugg.length ? (
              <View style={{ flexDirection: 'row', gap: space[2], flexWrap: 'wrap' }}>
                {sugg.map((w) => (
                  <Btn key={w} kind="secondary" size="sm" label={w} onPress={() => setSecret(`${words.slice(0, -1).join(' ')}${words.length > 1 ? ' ' : ''}${w} `)} />
                ))}
              </View>
            ) : null}
          </Card>
          <Note tone="signal" title="Only on your own phone">Never type your recovery phrase into a website or an app you didn't install yourself. Omega Wallet never sends it anywhere.</Note>
          <Btn label="Continue" size="lg" disabled={!valid} onPress={() => setStep('password')} />
        </>
      ) : null}
      {step === 'password' ? (
        <>
          <T role="bodySm" muted>Choose a password for this phone. It's not related to the phrase.</T>
          <PasswordForm
            cta="Import wallet"
            error={err}
            onSubmit={async (pw, bio) => {
              setErr(null);
              setStep('working');
              try {
                await importWallet(pw, kind, secret, { biometric: bio });
                setSecret('');
                router.replace('/');
              } catch (e) {
                setErr(e instanceof Error ? e.message : String(e));
                setStep('password');
              }
            }}
          />
        </>
      ) : null}
      {step === 'working' ? <Working title="Importing" line="Checking the phrase and encrypting it on this phone." /> : null}
    </Screen>
  );
}
