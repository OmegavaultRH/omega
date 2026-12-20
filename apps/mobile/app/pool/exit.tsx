/**
 * Emergency exit (ragequit): take a whole note back publicly to the account that put it in, without the pool's approval
 * service. The exit proof is made on this phone (it carries the note's commitment and nullifier hash, never its
 * secrets); then this wallet's review and signature. Quantum Privacy Pool notes sign with their one-time key instead.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { getAddress } from 'viem';
import { exitPathOf, isQuantumNote, poolOf, type Note as PoolNote, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { readClient } from '../../src/chain/reads';
import { saveNotes, useNotes } from '../../src/privacy/notes';
import { markExited, prepareExit } from '../../src/privacy/flows';
import { poolAmount, type PrivacyIntent } from '../../src/privacy/intents';
import { usePrivacyNetwork, useMissingKeyMb, useSigningAccount } from '../../src/privacy/usePrivacy';
import { space } from '../../src/theme';
import { Badge, Btn, Card, ErrorState, LoadingRows, Note, Row, Screen, T } from '../../src/ui';
import { NeedWallet, SignSheet } from '../../src/ui/sign';
import { NotesGate, ProofSteps } from '../../src/ui/privacyKit';

export default function PoolExit() {
  const [netL, reload] = usePrivacyNetwork();
  const state = useNotes();
  const net = netL.status === 'ok' ? netL.data : null;
  return (
    <Screen title="Emergency exit" kicker="TAKE A NOTE BACK PUBLICLY">
      {netL.status === 'error' ? <ErrorState title="Could not read the pools" body={netL.error} onRetry={reload} /> : null}
      {!net ? (netL.status === 'error' ? null : <LoadingRows rows={3} />) : !net.deployed ? <Note tone="signal">{net.notDeployedReason}</Note> : <NotesGate state={state}>{(c) => <ExitFlow net={net} c={c} />}</NotesGate>}
    </Screen>
  );
}

function ExitFlow({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const router = useRouter();
  const account = useSigningAccount();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tx, setTx] = useState<(PrivacyIntent & { noteId: string }) | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const missingMb = useMissingKeyMb(net, ['ragequit_main']);
  const list = c.notes.filter((n) => n.chainId === net.chainId && n.status === 'unspent');
  if (!account) return <NeedWallet action="sign an emergency exit" />;

  const start = async (n: PoolNote) => {
    const pool = poolOf(net, n.pool);
    if (!pool) return;
    setBusy(n.id);
    setErr(null);
    try {
      const t = await prepareExit(readClient(), net, n, c.notes, account, pool);
      setTx({ ...t, noteId: n.id });
    } catch (e) {
      setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 260) : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (done) {
    return (
      <Card hero>
        <Badge tone="good">EXITED</Badge>
        <Row label="Transaction" value={done} last />
        <T role="bodySm" muted>The money is back in your account. This exit is public: it links the deposit and the exit.</T>
        <Btn label="Done" onPress={() => router.back()} />
      </Card>
    );
  }

  return (
    <View style={{ gap: space[3] }}>
      <Note tone="dotted">Your money always has this way out, even if the pool never approves it. It goes back to the account that put it in, and that is public: it shows the deposit and the exit belong together. A private withdrawal is the better choice when it is available.</Note>
      {missingMb ? <Note tone="dotted">{`The first exit downloads its proving key once (about ${missingMb} MB), checked against the fingerprint built into this app.`}</Note> : null}
      <ProofSteps step={busy ? 'Making the exit proof on this phone…' : null} />
      {err ? <Note tone="bad">{err}</Note> : null}
      {list.length ? (
        list.map((n) => {
          const pool = poolOf(net, n.pool);
          const path = exitPathOf(n, c.notes);
          const owner = path.kind === 'ragequit' ? path.by : path.kind === 'exit_ragequit' ? path.owner : null;
          const mine = !!owner && getAddress(owner) === getAddress(account);
          return (
            <Card key={n.id}>
              <T role="label">{pool ? poolAmount(n.value, pool) : n.value}</T>
              <T role="bodySm" muted>
                {path.text}
              </T>
              {owner && !mine ? <Note tone="signal">{`Only ${getAddress(owner)} can use this exit. Select that account in Wallet.`}</Note> : null}
              {isQuantumNote(net, n) ? <T role="label" muted>Signed with the note's one-time post-quantum key; no proof needed.</T> : null}
              <Btn kind="secondary" label="Exit this note" icon="alert" busy={busy === n.id} disabled={!mine || !!busy} onPress={() => void start(n)} />
            </Card>
          );
        })
      ) : (
        <T role="bodySm" muted>No notes in the pools on this phone.</T>
      )}
      <SignSheet
        visible={!!tx}
        onClose={() => setTx(null)}
        intent={tx?.intent ?? null}
        summary={tx?.summary ?? []}
        omegaFee="None"
        onDone={(r) => {
          if (r.stage === 'confirmed' && tx) {
            const id = tx.noteId;
            void markExited(id, r.hash, saveNotes).then(() => setDone(r.hash));
          }
        }}
      />
    </View>
  );
}
