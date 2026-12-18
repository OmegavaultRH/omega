/** Wallet set-up pieces: password form with strength meter, recovery phrase grid, backup quiz, auth sheet, working view. */
import { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useApp } from '../state/store';
import { biometricStatus, type BiometricStatus } from '../platform/biometrics';
import { useSecretScreen } from '../platform/screenCapture';
import { gType, radius, space, useTheme } from '../theme';
import { backupChallenge, checkBackupAnswers, normalizeMnemonic, passwordStrength } from '../wallet/seedWallet';
import { Btn, Card, Field, Glass, Icon, Note, OmegaBlocks, Sheet, T, Toggle } from './index';
import { tap } from '../platform/haptics';

export function useBiometrics(): BiometricStatus | null {
  const [b, setB] = useState<BiometricStatus | null>(null);
  useEffect(() => {
    biometricStatus().then(setB).catch(() => setB({ available: false, label: 'Unknown' }));
  }, []);
  return b;
}

const STRENGTH = ['Too short', 'Too short', 'OK', 'Good', 'Strong'] as const;

export function PasswordForm({ onSubmit, cta, busy, error, showBio = true }: { onSubmit: (pw: string, bio: boolean) => void; cta: string; busy?: boolean; error?: string | null; showBio?: boolean }) {
  const { g } = useTheme();
  const bioStatus = useBiometrics();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [bio, setBio] = useState(true);
  const s = passwordStrength(pw);
  const mismatch = pw2.length > 0 && pw !== pw2;
  const ok = s >= 2 && pw === pw2;
  const bar = [g.bad, g.bad, g.warn, g.good, g.good][s];
  return (
    <View style={{ gap: space[3] }}>
      <Field label="Wallet password" secureTextEntry value={pw} onChangeText={setPw} mono={false} textContentType="newPassword" autoComplete="off" importantForAutofill="no" hint="At least 10 characters. It encrypts your wallet on this phone. OMEGA can't reset it." />
      <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }} accessibilityLabel={`Password strength: ${STRENGTH[s]}`}>
        {[1, 2, 3, 4].map((i) => (
          <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= s ? bar : g.fill2 }} />
        ))}
        <Text style={[gType('label'), { color: g.text2, width: 70, textAlign: 'right' }]}>{pw ? STRENGTH[s] : ''}</Text>
      </View>
      <Field label="Type it again" secureTextEntry value={pw2} onChangeText={setPw2} mono={false} textContentType="newPassword" autoComplete="off" importantForAutofill="no" error={mismatch ? "The two passwords don't match." : null} />
      {showBio ? (
        bioStatus?.available ? (
          <Toggle label={`Sign with ${bioStatus.label === 'Face' ? 'Face ID' : bioStatus.label.toLowerCase()}`} hint="Your phone checks it's you before each signature. The password always still works." value={bio} onChange={setBio} />
        ) : (
          <Note tone="dotted">{bioStatus ? `${bioStatus.reason ?? 'Biometrics are not available.'} You'll sign with your password.` : 'Checking for Face ID or fingerprint…'}</Note>
        )
      ) : null}
      {error ? <Note tone="bad">{error}</Note> : null}
      <Btn label={cta} size="lg" busy={!!busy} disabled={!ok || !!busy} onPress={() => onSubmit(pw, !!bioStatus?.available && bio)} />
    </View>
  );
}

/** While Argon2id runs (a few seconds): the Ω assembles block by block. */
export function Working({ title, line }: { title: string; line: string }) {
  return (
    <Card hero style={{ alignItems: 'center', paddingVertical: space[8], gap: space[4] }}>
      <OmegaBlocks size={64} assemble />
      <T role="heading" style={{ textAlign: 'center' }}>
        {title}
      </T>
      <T role="bodySm" muted style={{ textAlign: 'center' }}>
        {line}
      </T>
    </Card>
  );
}

/** Recovery phrase grid. Hidden until the user taps Reveal. Screenshots are blocked on this screen. */
export function PhraseGrid({ mnemonic }: { mnemonic: string }) {
  useSecretScreen('wallet-phrase');
  const { g } = useTheme();
  const [shown, setShown] = useState(false);
  const words = normalizeMnemonic(mnemonic).split(' ');
  return (
    <Glass level="strong" r={radius.lg} style={{ padding: space[3] }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }} accessibilityLabel={shown ? `Recovery phrase: ${words.join(' ')}` : 'Recovery phrase hidden'}>
        {words.map((w, i) => (
          <View key={i} style={{ width: '31.6%', flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: g.fill, borderRadius: radius.sm, paddingHorizontal: 8, paddingVertical: 9 }}>
            <Text style={[gType('data'), { color: g.text3, fontSize: 11, width: 18, textAlign: 'right' }]}>{i + 1}</Text>
            <Text selectable={false} style={[gType('data'), { color: g.text, fontSize: 14, fontWeight: '600' }]}>{shown ? w : '•••••'}</Text>
          </View>
        ))}
      </View>
      {!shown ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Reveal recovery phrase" onPress={() => { tap(); setShown(true); }} style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' }}>
          <Glass level="strong" elevated r={radius.pill} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 18, paddingVertical: 12 }}>
            <Icon name="eye" size={18} />
            <Text style={[gType('headline'), { color: g.text }]}>Tap to reveal</Text>
          </Glass>
        </Pressable>
      ) : null}
    </Glass>
  );
}

/** Backup flow: read the words, write them down, then prove it by picking three of them. */
export function BackupFlow({ mnemonic, onDone }: { mnemonic: string; onDone: () => void }) {
  // The phrase and the quiz are on screen: no screenshots / recordings (Android FLAG_SECURE).
  useSecretScreen('wallet-backup');
  const { g } = useTheme();
  const words = useMemo(() => normalizeMnemonic(mnemonic).split(' '), [mnemonic]);
  const [step, setStep] = useState<'read' | 'quiz' | 'done'>('read');
  const positions = useMemo(() => backupChallenge(words.length, (n) => Math.floor(Math.random() * n)), [words.length]);
  const [answers, setAnswers] = useState<string[]>([]);
  const [wrong, setWrong] = useState(false);
  const options = useMemo(
    () =>
      positions.map((p) => {
        const pool = new Set<string>([words[p]!]);
        while (pool.size < 4) pool.add(words[Math.floor(Math.random() * words.length)]!);
        return [...pool].sort();
      }),
    [positions, words],
  );
  if (step === 'read') {
    return (
      <View style={{ gap: space[3] }}>
        <Note tone="signal" title="Write these words on paper, in order">Anyone with these words can take your money. Never type them into a website or share a photo of them. No one from OMEGA will ever ask for them.</Note>
        <PhraseGrid mnemonic={mnemonic} />
        <Btn label="I wrote them down" size="lg" onPress={() => setStep('quiz')} />
      </View>
    );
  }
  if (step === 'quiz') {
    const i = answers.length;
    const p = positions[i]!;
    return (
      <View style={{ gap: space[3] }}>
        <T role="heading">Check your backup</T>
        <T role="bodySm" muted>
          Pick word #{p + 1}. ({i + 1} of {positions.length})
        </T>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space[2] }}>
          {options[i]!.map((w) => (
            <Pressable
              key={w}
              accessibilityRole="button"
              onPress={() => {
                tap();
                const next = [...answers, w];
                if (next.length === positions.length) {
                  if (checkBackupAnswers(mnemonic, positions, next)) {
                    setStep('done');
                    onDone();
                  } else {
                    setWrong(true);
                    setAnswers([]);
                  }
                } else setAnswers(next);
              }}
              style={{ width: '48%' }}
            >
              <Glass level="strong" r={radius.md} style={{ paddingVertical: 14, alignItems: 'center' }}>
                <Text style={[gType('data'), { color: g.text, fontSize: 16, fontWeight: '600' }]}>{w}</Text>
              </Glass>
            </Pressable>
          ))}
        </View>
        {wrong ? <Note tone="bad" title="That didn't match">Look at your paper again. You can go back to the words.</Note> : null}
        <Btn kind="quiet" label="Show the words again" onPress={() => { setWrong(false); setAnswers([]); setStep('read'); }} />
      </View>
    );
  }
  return (
    <Card tone="good" style={{ alignItems: 'center', paddingVertical: space[6] }}>
      <Icon name="check" size={32} color={g.good} strokeWidth={2.4} />
      <T role="heading">Backup checked</T>
      <T role="bodySm" muted style={{ textAlign: 'center' }}>
        Keep the paper somewhere safe and private. With it you can restore this wallet on any phone.
      </T>
    </Card>
  );
}

/** Asks for Face ID / fingerprint (if on) or the password, then runs `action`. */
export function AuthSheet({ visible, onClose, title, cta, action }: { visible: boolean; onClose: () => void; title: string; cta: string; action: (auth: { password: string } | { biometric: true }) => Promise<void> }) {
  const wallet = useApp((s) => s.wallet);
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (auth: { password: string } | { biometric: true }) => {
    setBusy(true);
    setErr(null);
    try {
      await action(auth);
      setPw('');
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet visible={visible} onClose={onClose} title={title}>
      {wallet?.biometric ? <Btn icon="face" label="Use Face ID / fingerprint" onPress={() => run({ biometric: true })} disabled={busy} /> : null}
      <Field label="Wallet password" secureTextEntry value={pw} onChangeText={setPw} mono={false} textContentType="password" autoComplete="off" importantForAutofill="no" />
      {err ? <Note tone="bad">{err}</Note> : null}
      <Btn label={cta} busy={busy} disabled={busy || pw.length < 10} onPress={() => run({ password: pw })} kind={wallet?.biometric ? 'secondary' : 'primary'} />
    </Sheet>
  );
}
