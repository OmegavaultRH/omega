/**
 * Shared pieces of the privacy-pool screens: the notes gate (set up, unlock or restore the encrypted notes file), the
 * proof progress (key download and check, then the proof on this phone), and the note list.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { exitPathOf, isSpendable, poolOf, type Note, type ShieldedNetwork, type VaultContents, type VaultState } from '@omega/privacy';
import { notes } from '../privacy/notes';
import { poolAmount } from '../privacy/intents';
import { useKeyProgress } from '../privacy/usePrivacy';
import { space, useTheme } from '../theme';
import { Badge, Btn, Card, Field, LoadingRows, Note as Hint, Pulse, Row, T } from './index';
import { Working } from './walletKit';

const frame = () => new Promise((r) => setTimeout(r, 40));
const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));

/** Children render only when the notes are unlocked; otherwise set up, unlock or restore. */
export function NotesGate({ state, children }: { state: VaultState; children: (c: VaultContents) => React.ReactNode }) {
  const router = useRouter();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    await frame();
    try {
      await f();
      setPw('');
      setPw2('');
    } catch (e) {
      setErr(/decrypt|passphrase|tag/i.test(errText(e)) ? 'That passphrase does not open this notes file.' : errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (state.status === 'unlocked') return <>{children(state.contents)}</>;
  if (state.status === 'loading') return <LoadingRows rows={2} />;
  if (busy) return <Working title={state.status === 'none' ? 'Creating your notes file' : 'Opening your notes'} line="Your passphrase is stretched on this phone (Argon2id). This takes a few seconds." />;
  if (state.status === 'error') return <Hint tone="bad" title="Could not read the notes file">{state.error}</Hint>;
  if (state.status === 'locked') {
    return (
      <Card>
        <T role="label">Unlock your private notes</T>
        <T role="bodySm" muted>Your notes are the secret receipts for money in the pools. They are encrypted on this phone with your notes passphrase.</T>
        <Field label="Notes passphrase" secureTextEntry value={pw} onChangeText={setPw} mono={false} autoComplete="off" importantForAutofill="no" textContentType="password" />
        {err ? <Hint tone="bad">{err}</Hint> : null}
        <Btn label="Unlock notes" icon="unlock" disabled={pw.length < 10} onPress={() => run(() => notes.unlock(pw))} />
        <Btn kind="quiet" size="sm" label="Restore a different backup" onPress={() => router.push('/pool/backup')} />
      </Card>
    );
  }
  const mismatch = pw2.length > 0 && pw !== pw2;
  return (
    <Card>
      <T role="label">Set up your private notes</T>
      <T role="bodySm" muted>Each deposit creates a secret note: the only way to take that money out again. Notes are kept on this phone in one file, encrypted with a passphrase you choose. Omega never sees them and can't reset the passphrase.</T>
      <Field label="Notes passphrase" secureTextEntry value={pw} onChangeText={setPw} mono={false} autoComplete="off" importantForAutofill="no" textContentType="newPassword" hint="At least 10 characters. You need it on every device where you open these notes." />
      <Field label="Type it again" secureTextEntry value={pw2} onChangeText={setPw2} mono={false} autoComplete="off" importantForAutofill="no" textContentType="newPassword" error={mismatch ? "The two passphrases don't match." : null} />
      {err ? <Hint tone="bad">{err}</Hint> : null}
      <Btn label="Create notes file" icon="lock" disabled={pw.length < 10 || pw !== pw2} onPress={() => run(() => notes.create(pw))} />
      <Btn kind="secondary" label="Restore a backup" icon="download" onPress={() => router.push('/pool/backup')} />
    </Card>
  );
}

/** Proof progress: the key download (first time only), the checks, then the proof itself. */
export function ProofSteps({ step }: { step: string | null }) {
  const { g } = useTheme();
  const p = useKeyProgress();
  if (!step && !p) return null;
  const mb = (n: number) => (n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0);
  return (
    <Card>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Pulse />
        <T role="label" style={{ flex: 1 }}>
          {p?.state === 'downloading' ? `Downloading the proving key (${mb(p.bytes ?? 0)} of ${mb(p.total)} MB)` : p?.state === 'checking' ? 'Checking the proving keys on this phone…' : step}
        </T>
      </View>
      {p?.state === 'downloading' ? (
        <View style={{ height: 4, borderRadius: 2, backgroundColor: g.fill2, overflow: 'hidden' }}>
          <View style={{ height: 4, width: `${Math.min(100, Math.round(((p.bytes ?? 0) / p.total) * 100))}%`, backgroundColor: g.text }} />
        </View>
      ) : null}
      <T role="bodySm" muted>
        The proof is made on this phone. Your note's secrets never leave it. Keep the app open until this finishes.
      </T>
    </Card>
  );
}

const STATUS: Record<Note['status'], { word: string; tone: 'good' | 'info' | 'neutral' }> = {
  unspent: { word: 'Ready', tone: 'good' },
  pending: { word: 'Waiting', tone: 'info' },
  spent: { word: 'Spent', tone: 'neutral' },
  exited: { word: 'Exited', tone: 'neutral' },
};

/** Notes on this network, newest first. `onPick` makes ready notes tappable. */
export function NoteList({ net, c, onPick, filter }: { net: ShieldedNetwork; c: VaultContents; onPick?: (n: Note) => void; filter?: (n: Note) => boolean }) {
  const list = c.notes.filter((n) => n.chainId === net.chainId && (!filter || filter(n))).sort((a, b) => b.createdAt - a.createdAt);
  if (!list.length) return <T role="bodySm" muted>No notes here yet.</T>;
  return (
    <View style={{ gap: space[2] }}>
      {list.map((n) => {
        const pool = poolOf(net, n.pool);
        const s = STATUS[n.status];
        const path = exitPathOf(n, c.notes);
        return (
          <Card key={n.id} {...(onPick && isSpendable(n) ? { onPress: () => onPick(n), label: `Note ${n.id.slice(2, 10)}` } : {})}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
              <T role="label" style={{ flex: 1 }}>
                {pool ? poolAmount(n.value, pool) : n.value}
              </T>
              <Badge tone={s.tone} plain>
                {s.word}
              </Badge>
            </View>
            <Row label="Pool" value={pool?.label ?? n.pool} mono={false} />
            <Row label="From" value={n.origin.kind === 'deposit' ? 'Your deposit' : n.origin.kind === 'change' ? 'Change of a withdrawal' : n.origin.kind === 'received' ? 'Received' : 'A private action'} mono={false} last={n.status !== 'unspent'} />
            {n.status === 'unspent' ? <Row label="Emergency exit" value={path.kind === 'ragequit' || path.kind === 'exit_ragequit' ? 'Available' : 'Not saved on this phone'} mono={false} last /> : null}
          </Card>
        );
      })}
    </View>
  );
}
