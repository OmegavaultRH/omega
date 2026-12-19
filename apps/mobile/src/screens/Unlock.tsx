import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { session, setState, useApp } from '../state/store';
import { unlockWithPassphrase } from '../vault/session';
import { verifyAuth } from '../wallet/service';
import { useSecretScreen } from '../platform/screenCapture';
import { gType, space, useTheme } from '../theme';
import { Btn, Field, Glass, Note, OmegaBlocks, Rise } from '../ui';

const REASON: Record<string, string> = {
  idle: 'Locked after inactivity.',
  absolute: 'Locked: we lock every 30 minutes to keep you safe.',
  background: 'Locked when you left the app.',
  manual: 'Locked.',
  not_unlocked: 'Locked.',
};

/** Full-screen lock: frosted glass over the app, the Ω assembling, then Face ID or the password. */
export function UnlockScreen() {
  useSecretScreen('unlock');
  const { g } = useTheme();
  const insets = useSafeAreaInsets();
  const reason = useApp((s) => s.lockReason);
  const wallet = useApp((s) => s.wallet);
  const vault = useApp((s) => s.vault);
  const vaultBio = useApp((s) => s.prefs.biometrics);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const done = () => {
    session.unlock(Date.now());
    setState({ locked: false }, false);
  };
  const bio = async () => {
    setBusy(true);
    setErr(null);
    try {
      await verifyAuth({ biometric: true });
      done();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (wallet?.biometric) bio().catch(() => undefined);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const unlock = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (wallet) {
        await verifyAuth({ password: pass });
        done();
      } else {
        const r = await unlockWithPassphrase(pass);
        if (!r.ok) setErr(r.message);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setPass('');
    }
  };

  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: g.bg }]}>
      <Glass r={0} level="weak" blurAmount="strong" style={StyleSheet.absoluteFill} />
      <View style={{ flex: 1, paddingTop: insets.top + space[10], paddingHorizontal: space[5], paddingBottom: insets.bottom + space[4], justifyContent: 'space-between' }}>
        <View style={{ alignItems: 'center', gap: space[4] }}>
          <OmegaBlocks size={72} assemble />
          <Text style={[gType('display'), { color: g.text }]}>Omega Wallet</Text>
          <Text style={[gType('callout'), { color: g.text2, textAlign: 'center' }]}>
            {REASON[reason] ?? REASON.not_unlocked} {wallet ? 'Unlock your wallet.' : `Unlock your device key${vault ? ` (${vault.deviceLabel})` : ''}.`}
          </Text>
        </View>
        <Rise style={{ gap: space[3] }}>
          {wallet?.biometric ? <Btn label="Unlock with Face ID" icon="face" size="lg" busy={busy} onPress={bio} /> : null}
          <Field label={wallet ? 'Wallet password' : 'Passphrase'} secureTextEntry value={pass} onChangeText={setPass} error={err} mono={false} textContentType="password" autoComplete="off" importantForAutofill="no" onSubmitEditing={unlock} />
          <Btn kind={wallet?.biometric ? 'secondary' : 'primary'} label={busy ? 'Unlocking…' : 'Unlock'} busy={busy} disabled={busy || pass.length === 0} onPress={unlock} hint={!wallet && vaultBio ? 'Your phone asks for your face or fingerprint first, then Omega Wallet checks your passphrase.' : undefined} />
          <Note tone="dotted">Unlocking only opens the app on this phone. Every payment still needs its own review and confirmation.</Note>
        </Rise>
      </View>
    </View>
  );
}
