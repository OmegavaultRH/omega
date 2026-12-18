import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { RECOVERY_LOSS_WARNING } from '@omega/crypto';
import { resetAll, useApp } from '../src/state/store';
import { wipeKeyMaterial } from '../src/platform/secureKeys';
import { deleteWalletStorage } from '../src/wallet/keystore';
import { useTheme, space } from '../src/theme';
import { Btn, Field, Row, Screen, Stamp, T, Toggle } from '../src/ui';

const PHRASE = 'ERASE THIS PHONE';

export default function Wipe() {
  const { c } = useTheme();
  const router = useRouter();
  const vault = useApp((s) => s.vault);
  const recovery = useApp((s) => s.recovery);
  const wallet = useApp((s) => s.wallet);
  const [understood, setUnderstood] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = understood && typed.trim() === PHRASE;

  return (
    <Screen title="Erase local data" kicker="THIS PHONE ONLY · CAN'T BE UNDONE">
      <View style={{ backgroundColor: c.inverse, borderRadius: 20, padding: space[4], gap: space[2] }}>
        <Stamp tone="outline">CHECK YOUR BACKUP</Stamp>
        <T role="heading" color={c.onInverse}>
          {vault || wallet ? 'This deletes the only copy of the keys on this phone.' : 'This deletes OMEGA’s settings and activity on this phone.'}
        </T>
        <T role="bodySm" color={c.onInverse}>
          {RECOVERY_LOSS_WARNING}
        </T>
      </View>
      <Row label="Wallet on this phone" value={wallet ? 'Yes — will be erased' : 'None'} sub={wallet ? (wallet.backedUp ? 'Recovery phrase checked' : 'Recovery phrase NOT backed up') : undefined} />
      {wallet && !wallet.backedUp ? <Btn kind="secondary" label="Back up the recovery phrase first" hint="Without it, the money in this wallet is lost after erasing." onPress={() => router.push('/wallet/backup')} /> : null}
      <Row label="Vault key on this phone" value={vault ? 'Yes — will be erased' : 'None'} />
      <Row label="Recovery kit created" value={recovery ? 'Yes' : 'NO'} />
      <Row label="Recovery kit verified" value={recovery?.verifiedAt ? 'Yes' : 'NO'} last />
      {vault && !recovery?.verifiedAt ? (
        <Btn kind="secondary" label="Check recovery kit first" hint="Please do this before erasing your key." onPress={() => router.push('/vault/recovery')} />
      ) : null}
      <T role="bodySm" muted>
        Nothing on the blockchain changes. Your other devices and recovery kit are not affected. To fully stop this phone approving for a vault, also remove it from another device.
      </T>
      <Toggle label="I understand this can't be undone" value={understood} onChange={setUnderstood} />
      <Field label={`TYPE “${PHRASE}” TO CONFIRM`} value={typed} onChangeText={setTyped} autoCapitalize="characters" />
      <Btn
        kind="primary"
        label={busy ? 'Erasing…' : 'Erase local data'}
        disabled={!ready || busy}
        onPress={async () => {
          setBusy(true);
          await wipeKeyMaterial();
          await deleteWalletStorage();
          await resetAll();
          router.replace('/onboarding');
        }}
      />
    </Screen>
  );
}
