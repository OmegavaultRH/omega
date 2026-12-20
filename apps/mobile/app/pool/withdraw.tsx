/**
 * Private withdrawal from a privacy pool to any address, with the shared pipeline (@omega/privacy): review (what becomes
 * public, what stays unlinked, the limits, the local screening of the pool call) → proof made on this phone → sent by
 * the Omega relayer (it pays the network fee from the amount; this wallet stays out of it) or by this wallet (it then
 * becomes the public sender). The change, if any, becomes a new note sealed before the proof is made.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { getAddress, type Hex } from 'viem';
import { buildWithdraw, isQuantumNote, isSpendable, poolOf, prepareAction, proveAction, relayable, RELAYER_ERROR_TEXT, SELF_RELAY_WARNING, ServiceError, settleAction, submitAction, type Note as PoolNote, type Prepared, type Proved, type RelayMode, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { readClient } from '../../src/chain/reads';
import { ADDRESS_ERRORS, checkAddressInput } from '../../src/lib/address';
import { saveNotes, useNotes } from '../../src/privacy/notes';
import { parsePoolAmount, poolAmount, selfWithdrawIntent, type PrivacyIntent } from '../../src/privacy/intents';
import { usePrivacyNetwork, useMissingKeyMb, useSigningAccount } from '../../src/privacy/usePrivacy';
import { space } from '../../src/theme';
import { AmountInput, Badge, Btn, Card, Choice, ErrorState, Field, LoadingRows, Note, Row, Screen, T } from '../../src/ui';
import { NeedWallet, SignSheet } from '../../src/ui/sign';
import { NoteList, NotesGate, ProofSteps } from '../../src/ui/privacyKit';
import type { SendProgress } from '../../src/wallet/tx';

const errText = (e: unknown) => {
  if (e instanceof ServiceError) return RELAYER_ERROR_TEXT[e.code] ?? e.message;
  return e instanceof Error ? e.message.split('\n')[0]!.slice(0, 260) : String(e);
};

export default function PoolWithdraw() {
  const [netL, reload] = usePrivacyNetwork();
  const state = useNotes();
  const net = netL.status === 'ok' ? netL.data : null;
  return (
    <Screen title="Withdraw privately" kicker="TAKE MONEY OUT OF A PRIVACY POOL">
      {netL.status === 'error' ? <ErrorState title="Could not read the pools" body={netL.error} onRetry={reload} /> : null}
      {!net ? (netL.status === 'error' ? null : <LoadingRows rows={3} />) : !net.deployed ? <Note tone="signal">{net.notDeployedReason}</Note> : <NotesGate state={state}>{(c) => <WithdrawFlow net={net} c={c} />}</NotesGate>}
    </Screen>
  );
}

function WithdrawFlow({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const router = useRouter();
  const p = useLocalSearchParams<{ note?: string }>();
  const account = useSigningAccount();
  const spendable = c.notes.filter((n) => n.chainId === net.chainId && isSpendable(n));
  const [noteId, setNoteId] = useState<string | null>(spendable.find((n) => n.id === p.note)?.id ?? (spendable.length === 1 ? spendable[0]!.id : null));
  const note = spendable.find((n) => n.id === noteId) ?? null;
  const pool = note ? poolOf(net, note.pool) : undefined;
  const canRelay = !!note && relayable(net, note);
  const [mode, setMode] = useState<RelayMode>(canRelay ? 'relayer' : 'self');
  const effMode: RelayMode = canRelay ? mode : 'self';
  const [amountText, setAmountText] = useState('');
  const [to, setTo] = useState('');
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [proved, setProved] = useState<Proved | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [doneHash, setDoneHash] = useState<Hex | null>(null);
  const [selfTx, setSelfTx] = useState<PrivacyIntent | null>(null);
  const missingMb = useMissingKeyMb(net, note && isQuantumNote(net, note) ? ['withdraw_pq_main'] : ['withdraw_main']);

  if (!spendable.length) return <Note tone="dotted" title="Nothing to withdraw yet">Deposits become usable once they land in the pool. Check the Privacy tab for your notes.</Note>;
  if (!note || !pool) {
    return (
      <View style={{ gap: space[3] }}>
        <T role="label">Choose the note to take money from</T>
        <NoteList net={net} c={c} filter={isSpendable} onPick={(n: PoolNote) => setNoteId(n.id)} />
      </View>
    );
  }

  const amount = amountText.trim() ? parsePoolAmount(amountText, pool, BigInt(note.value)) : { amount: BigInt(note.value), error: null };
  const addr = checkAddressInput(to);
  const ready = !!amount.amount && !amount.error && addr.ok && (effMode === 'relayer' || !!account);

  const run = async (f: () => Promise<void>) => {
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setStep(null);
    }
  };

  const review = () =>
    run(async () => {
      if (!addr.ok || !amount.amount) return;
      setStep('Reading the pool…');
      const built = buildWithdraw({ net, note, amount: amount.amount, recipient: addr.address });
      setPrep(await prepareAction(readClient(), net, note, built, { mode: effMode, account }));
    });

  const prove = () =>
    run(async () => {
      if (!prep) return;
      setStep('Preparing the proof…');
      const pr = await proveAction(readClient(), net, prep, saveNotes, setStep);
      if (prep.mode === 'self' && account) setSelfTx(selfWithdrawIntent(net.chainId, account, prep.source, pr.call, prep.built.withdrawn, getAddress(prep.w.recipient)));
      setProved(pr);
    });

  const relay = () =>
    run(async () => {
      if (!prep || !proved) return;
      const s = await submitAction(readClient(), net, prep, proved, saveNotes, setStep);
      setDoneHash(s.txHash);
    });

  const onSent = (r: SendProgress) => {
    if (!prep || !proved || !('hash' in r) || !r.hash) return;
    const hash = r.hash;
    setSheet(false);
    void run(async () => {
      setStep('Recording the withdrawal…');
      await settleAction(readClient(), net, prep, proved, hash, saveNotes, setStep);
      setDoneHash(hash);
    });
  };

  if (doneHash) {
    return (
      <Card hero>
        <Badge tone="good">WITHDRAWN</Badge>
        <Row label="To" value={prep ? getAddress(prep.w.recipient) : ''} />
        <Row label="Transaction" value={doneHash} last />
        <T role="bodySm" muted>{proved?.changeNoteId ? 'The rest of the note stays in the pool as a new note on this phone. Back up your notes.' : 'The whole note was used.'}</T>
        <Btn label="Back up my notes" icon="download" onPress={() => router.replace('/pool/backup')} />
        <Btn kind="secondary" label="Done" onPress={() => router.back()} />
      </Card>
    );
  }

  if (prep) {
    const r = prep.review;
    return (
      <View style={{ gap: space[3] }}>
        <Card>
          <T role="label">{r.title}</T>
          {r.publicRows.map((x, i) => (
            <Row key={`${x.label}-${i}`} label={x.label} value={x.value} mono={false} last={i === r.publicRows.length - 1} />
          ))}
        </Card>
        <Card>
          <T role="micro" muted>
            STAYS UNLINKED
          </T>
          {r.unlinkedRows.map((x, i) => (
            <Row key={`${x.label}-${i}`} label={x.label} value={x.value} mono={false} last={i === r.unlinkedRows.length - 1} />
          ))}
          <Row label="Deposits it hides among" value={String(prep.anonymitySet)} last />
        </Card>
        {prep.mode === 'self' ? <Note tone="signal" title="Sent from your wallet">{SELF_RELAY_WARNING}</Note> : null}
        <Note tone="dotted" title="Limits">{r.limits.join(' ')}</Note>
        <Card>
          <Row label="Check of the pool call" value={prep.analysis.verdictText} mono={false} last />
        </Card>
        {missingMb ? <Note tone="dotted">{`The first proof downloads the proving key once (about ${missingMb} MB), checked against the fingerprint built into this app. Wi-Fi recommended.`}</Note> : null}
        <ProofSteps step={step} />
        {err ? <Note tone="bad">{err}</Note> : null}
        {!proved ? (
          <>
            <Btn label="Make the proof on this phone" icon="shield" size="lg" busy={!!step} disabled={!!step || prep.analysis.verdict === 'high_risk'} onPress={() => void prove()} />
            <Btn kind="quiet" label="Change something" disabled={!!step} onPress={() => setPrep(null)} />
          </>
        ) : prep.mode === 'relayer' ? (
          <Btn label="Send through the relayer" icon="send" size="lg" busy={!!step} disabled={!!step} onPress={() => void relay()} />
        ) : (
          <Btn label="Review and sign" icon="key" size="lg" busy={!!step} disabled={!!step} onPress={() => setSheet(true)} />
        )}
        {selfTx ? <SignSheet visible={sheet} onClose={() => setSheet(false)} intent={selfTx.intent} summary={selfTx.summary} omegaFee="None" onDone={onSent} /> : null}
      </View>
    );
  }

  return (
    <View style={{ gap: space[3] }}>
      <Card>
        <Row label="From note" value={`${poolAmount(note.value, pool)} · ${pool.label}`} mono={false} />
        {spendable.length > 1 ? <Btn kind="quiet" size="sm" label="Use another note" onPress={() => setNoteId(null)} /> : null}
      </Card>
      <AmountInput label={`Amount (${pool.symbol}). Empty = the whole note`} value={amountText} onChange={setAmountText} symbol={pool.symbol} onMax={() => setAmountText('')} error={amount.error} />
      <Field label="Send to (address)" placeholder="0x…" autoCapitalize="none" autoCorrect={false} value={to} onChangeText={setTo} error={to && !addr.ok ? ADDRESS_ERRORS[addr.reason] : null} hint="For privacy, use a fresh address that has never touched your other accounts." />
      {canRelay ? (
        <Choice label="Who sends it" value={mode} onChange={setMode} options={[{ key: 'relayer', label: 'Omega relayer' }, { key: 'self', label: 'This wallet' }]} />
      ) : (
        <Note tone="dotted">{isQuantumNote(net, note) ? 'Quantum Privacy Pool withdrawals are sent from your own wallet.' : 'No relayer is available, so this wallet sends it.'}</Note>
      )}
      {effMode === 'relayer' ? <T role="bodySm" muted>The relayer sends the withdrawal and takes a small fee from the amount for the network cost (at most 20%, shown before you confirm). Your wallet does not appear.</T> : null}
      {effMode === 'self' && !account ? <NeedWallet action="send this withdrawal" /> : null}
      <ProofSteps step={step} />
      {err ? <Note tone="bad">{err}</Note> : null}
      <Btn label="Review withdrawal" icon="shield" size="lg" busy={!!step} disabled={!ready || !!step} onPress={() => void review()} />
    </View>
  );
}
