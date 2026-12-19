/**
 * Vault backup words on screen: show 24 new words once (screenshots blocked), then three typed back, and the recovery
 * wait picker. "None" is offered only for vaults of a factory that accepts it (vaultFactoryV2).
 */
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { delayText, RECOVERY_DELAY_PRESETS_DAYS } from '@omega/security';
import { wordCheckPositions } from '../lib/vaultWords';
import { useSecretScreen } from '../platform/screenCapture';
import { vaultWords } from '../vault/words';
import { space } from '../theme';
import { Btn, Choice, Field, Note, T, Toggle } from './index';
import { PhraseGrid } from './walletKit';

type DelayKey = `${(typeof RECOVERY_DELAY_PRESETS_DAYS)[number]}`;

/** Recovery wait picker. "None" only where the vault factory accepts it. */
export function DelayPick({ days, onDays, noneAllowed, backup = 'your 24 words' }: { days: number; onDays: (n: number) => void; noneAllowed: boolean; backup?: string }) {
  const options = RECOVERY_DELAY_PRESETS_DAYS.filter((n) => n !== 0 || noneAllowed).map((n) => ({ key: String(n) as DelayKey, label: delayText(n * 86_400) }));
  return (
    <View style={{ gap: space[2] }}>
      <T role="micro" muted>
        HOW LONG A RECOVERY WAITS (SO YOU CAN STOP ONE YOU DIDN'T START)
      </T>
      <Choice label="Recovery wait" value={String(days) as DelayKey} options={options} onChange={(k) => onDays(Number(k))} />
      {days === 0 ? (
        <Note tone="signal">No waiting time: anyone with {backup} can take the vault at once, and you can't stop it.</Note>
      ) : (
        <Note tone="dotted">If someone gets {backup}, they must wait this long, and any of your devices can cancel. If you lose every device, you wait this long too.</Note>
      )}
    </View>
  );
}

/** New words: shown once, written down, then three typed back and compared in memory. */
export function NewWords({ words, onChecked }: { words: string[]; onChecked: () => void }) {
  useSecretScreen('vault-words');
  const [written, setWritten] = useState(false);
  const [checking, setChecking] = useState(false);
  const positions = useMemo(() => wordCheckPositions(words.length, (n) => Math.floor(Math.random() * n)), [words.length]);
  const [typed, setTyped] = useState<string[]>(['', '', '']);
  const [err, setErr] = useState<string | null>(null);
  if (!checking) {
    return (
      <View style={{ gap: space[3] }}>
        <Note tone="signal" title="Write these 24 words on paper, in order">These words are the only backup of your vault. No screenshots, no copy and paste. Anyone with them can start a recovery of your vault.</Note>
        <PhraseGrid mnemonic={words.join(' ')} />
        <Toggle label="I wrote down all 24 words in order" value={written} onChange={setWritten} />
        <Btn label="Check my words" disabled={!written} onPress={() => setChecking(true)} />
      </View>
    );
  }
  return (
    <View style={{ gap: space[3] }}>
      <T role="bodySm" muted>
        Type these words from your paper.
      </T>
      {positions.map((p, i) => (
        <Field key={p} label={`WORD #${p + 1}`} value={typed[i] ?? ''} onChangeText={(v) => setTyped((t) => t.map((x, j) => (j === i ? v : x)))} autoCapitalize="none" autoCorrect={false} autoComplete="off" importantForAutofill="no" spellCheck={false} />
      ))}
      {err ? <Note tone="bad">{err}</Note> : null}
      <Btn
        label="Check"
        disabled={typed.some((w) => !w.trim())}
        onPress={() => {
          setErr(null);
          try {
            if (vaultWords.check(positions.map((index, i) => ({ index, word: typed[i] ?? '' })))) {
              setTyped(['', '', '']);
              onChecked();
            } else setErr("That didn't match. Look at your paper again.");
          } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
          }
        }}
      />
      <Btn kind="quiet" label="Show the words again" onPress={() => { setChecking(false); setTyped(['', '', '']); setErr(null); }} />
    </View>
  );
}
