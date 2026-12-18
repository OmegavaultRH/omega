import { useState } from 'react';
import { useRouter } from 'expo-router';
import { useApp } from '../../src/state/store';
import { markBackedUp, revealPhrase } from '../../src/wallet/service';
import { Btn, Note, Screen } from '../../src/ui';
import { AuthSheet, BackupFlow } from '../../src/ui/walletKit';

export default function Backup() {
  const router = useRouter();
  const wallet = useApp((s) => s.wallet);
  const [phrase, setPhrase] = useState<string | null>(null);
  const [ask, setAsk] = useState(false);
  if (!wallet) {
    return (
      <Screen title="Back up">
        <Note tone="dotted">No wallet on this phone.</Note>
      </Screen>
    );
  }
  return (
    <Screen title="Recovery phrase" kicker="BACK UP">
      {!wallet.hasMnemonic ? <Note tone="dotted" title="No phrase for this wallet">It was imported from a private key. Keep that key backed up where you got it.</Note> : phrase ? (
        <BackupFlow mnemonic={phrase} onDone={() => { markBackedUp(); setPhrase(null); }} />
      ) : (
        <>
          <Note tone="signal" title="Somewhere private">Make sure nobody can see your screen. Screenshots are blocked while the words are shown.</Note>
          <Btn label="Show my recovery phrase" size="lg" icon="eye" onPress={() => setAsk(true)} />
          {wallet.backedUp ? <Note tone="good">You already checked this backup. You can view it again any time.</Note> : null}
        </>
      )}
      <Btn kind="quiet" label="Done" onPress={() => router.back()} />
      <AuthSheet visible={ask} onClose={() => setAsk(false)} title="Unlock to show" cta="Show phrase" action={async (auth) => setPhrase(await revealPhrase(auth))} />
    </Screen>
  );
}
