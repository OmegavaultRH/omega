/**
 * Deposit into a privacy pool from this phone's wallet. The note's secrets are made and sealed into the notes file
 * first; then the wallet's review (simulation, screening, hold to sign). For USDG an exact allowance comes first.
 * After the deposit confirms, its leaf is recorded from the receipt; a deposit that never went out is forgotten.
 */
import { useRef, useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { NATIVE, type PoolInfo, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { readClient } from '../../src/chain/reads';
import { notesStore, saveNotes, useNotes } from '../../src/privacy/notes';
import { allowanceNeeded, depositProblem, dropPendingDeposit, settleDeposit, startDeposit } from '../../src/privacy/flows';
import { afterDepositFee, approveIntent, parsePoolAmount, poolAmount, type PrivacyIntent } from '../../src/privacy/intents';
import { depositPools } from '../../src/privacy/network';
import { usePrivacyNetwork, useSigningAccount } from '../../src/privacy/usePrivacy';
import { space } from '../../src/theme';
import { AmountInput, Badge, Btn, Card, Choice, ErrorState, LoadingRows, Note, Row, Screen, T } from '../../src/ui';
import { NeedWallet, SignSheet } from '../../src/ui/sign';
import { NotesGate } from '../../src/ui/privacyKit';
import type { SendProgress } from '../../src/wallet/tx';

export default function PoolDeposit() {
  const [netL, reload] = usePrivacyNetwork();
  const state = useNotes();
  const net = netL.status === 'ok' ? netL.data : null;
  return (
    <Screen title="Deposit" kicker="PUT MONEY INTO A PRIVACY POOL">
      {netL.status === 'error' ? <ErrorState title="Could not read the pools" body={netL.error} onRetry={reload} /> : null}
      {!net ? (netL.status === 'error' ? null : <LoadingRows rows={3} />) : !net.deployed ? <Note tone="signal">{net.notDeployedReason}</Note> : <NotesGate state={state}>{(c) => <DepositForm net={net} c={c} />}</NotesGate>}
    </Screen>
  );
}

type Done = { kind: 'landed' | 'waiting' | 'dropped'; hash?: string };

function DepositForm({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const router = useRouter();
  const account = useSigningAccount();
  const pools = depositPools(net);
  const [poolAddr, setPoolAddr] = useState(pools[0]?.address ?? '');
  const pool: PoolInfo = pools.find((p) => p.address === poolAddr) ?? pools[0]!;
  const [text, setText] = useState('');
  const parsed = parsePoolAmount(text, pool);
  const [tx, setTx] = useState<(PrivacyIntent & { step: 'approve' | 'deposit' }) | null>(null);
  const pendingNote = useRef<string | null>(null);
  const sent = useRef(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  void c;

  if (!account) return <NeedWallet action="put money into a pool" />;
  const problem = parsed.error ?? (parsed.amount !== null ? depositProblem(pool, parsed.amount) : null);

  const openDeposit = async () => {
    const { noteId, tx: t } = await startDeposit(net, pool, account, parsed.amount!, saveNotes);
    pendingNote.current = noteId;
    sent.current = false;
    setTx({ ...t, step: 'deposit' });
  };

  const review = async () => {
    if (!parsed.amount || problem) return;
    setBusy(true);
    setErr(null);
    try {
      const need = await allowanceNeeded(readClient(), pool, account, parsed.amount);
      if (need > 0n) setTx({ ...approveIntent(net.chainId, account, pool, need), step: 'approve' });
      else await openDeposit();
    } catch (e) {
      setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onDone = async (r: SendProgress) => {
    if (!tx) return;
    if (tx.step === 'approve') {
      if (r.stage === 'confirmed') setTimeout(() => void openDeposit().catch((e: unknown) => setErr(String((e as Error)?.message ?? e))), 400);
      return;
    }
    const id = pendingNote.current;
    if (!id) return;
    if (r.stage === 'failed' && !r.hash) {
      await dropPendingDeposit(id, saveNotes);
      pendingNote.current = null;
      return;
    }
    if (!('hash' in r) || !r.hash) return;
    sent.current = true;
    const current = () => {
      const s = notesStore.get();
      return s.status === 'unlocked' ? s.contents : null;
    };
    try {
      const out = await settleDeposit(readClient(), id, r.hash, current, saveNotes);
      setDone({ kind: out === 'unspent' ? 'landed' : out === 'dropped' ? 'dropped' : 'waiting', hash: r.hash });
    } catch {
      setDone({ kind: 'waiting', hash: r.hash });
    }
    pendingNote.current = null;
  };

  const onClose = () => {
    const id = pendingNote.current;
    setTx(null);
    // Closed before anything was sent: the pending note goes (nothing reached the chain).
    if (id && !sent.current) {
      pendingNote.current = null;
      void dropPendingDeposit(id, saveNotes);
    }
  };

  if (done) {
    return (
      <Card hero>
        <Badge tone={done.kind === 'landed' ? 'good' : done.kind === 'waiting' ? 'info' : 'warn'}>{done.kind === 'landed' ? 'IN THE POOL' : done.kind === 'waiting' ? 'SENT' : 'NOT DEPOSITED'}</Badge>
        <T role="bodySm">
          {done.kind === 'landed'
            ? 'Your deposit is in the pool and its note is saved on this phone. It can be taken out privately once the pool’s approval service includes it (usually within minutes), or at any time with the emergency exit.'
            : done.kind === 'waiting'
              ? 'Sent. The note is saved and updates when the deposit confirms (the Privacy tab checks the pool).'
              : 'The deposit failed on chain, so nothing went in and the note was removed. Only the network fee was used.'}
        </T>
        <Btn label="Back up my notes" icon="download" onPress={() => router.replace('/pool/backup')} />
        <Btn kind="secondary" label="Done" onPress={() => router.back()} />
      </Card>
    );
  }

  return (
    <View style={{ gap: space[3] }}>
      {pools.length > 1 ? <Choice label="Pool" value={pool.address} onChange={(k) => setPoolAddr(k)} options={pools.map((p) => ({ key: p.address, label: p.kind === 'quantum' ? `${p.symbol} quantum` : p.symbol }))} /> : null}
      <Card>
        <AmountInput label={`Amount (${pool.symbol})`} value={text} onChange={setText} symbol={pool.symbol} token={{ address: pool.asset === NATIVE ? 'native' : pool.asset, chainId: net.chainId }} error={text ? problem : null} />
        <Row label="Pool" value={pool.label} mono={false} />
        <Row label="Smallest deposit" value={poolAmount(pool.minDeposit, pool)} />
        <Row label="Pool deposit fee" value={`${(pool.vettingFeeBps / 100).toFixed(2)}%`} sub="Kept by the pool, then sent to Omega's fee collector. Read live from the pool." />
        <Row label="Private balance after the fee" value={parsed.amount && !problem ? poolAmount(afterDepositFee(parsed.amount, pool), pool) : 'Type an amount'} last />
      </Card>
      {pool.kind === 'quantum' ? <Note tone="dotted" title="Quantum Privacy Pool">Each deposit gets its own one-time post-quantum key (ML-DSA), kept in your notes. Withdrawals from this pool are sent from your own wallet.</Note> : null}
      <Note tone="dotted">Putting money in is public: it shows your account, the pool and the amount. What stays private is which later withdrawal uses it.</Note>
      {pool.asset !== NATIVE ? <Badge tone="info" plain>{`Two steps: allow exactly this ${pool.symbol}, then deposit`}</Badge> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
      <Btn label="Review deposit" icon="arrowDown" size="lg" busy={busy} disabled={!parsed.amount || !!problem || busy} onPress={() => void review()} />
      <SignSheet visible={!!tx} onClose={onClose} intent={tx?.intent ?? null} summary={tx?.summary ?? []} omegaFee={tx?.step === 'deposit' ? `${(pool.vettingFeeBps / 100).toFixed(2)}% pool deposit fee, inside the amount` : 'None'} onDone={(r) => void onDone(r)} />
    </View>
  );
}
