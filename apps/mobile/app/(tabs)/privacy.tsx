/**
 * Privacy: stealth addresses and the privacy pools on Robinhood Chain. Pools use the same shared code as the web app
 * and the extension (@omega/privacy): notes encrypted on this phone (src/privacy/notes.ts), proofs made on this phone
 * in a hidden WebView (src/privacy/proverHost.ts), transactions signed by this phone's wallet through its normal review.
 * Deposit, private withdrawal (by the Omega relayer or from this wallet), emergency exit, private balance and backups.
 */
import { useEffect, useState } from 'react';
import { Alert, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { needsBackup, reconcileSpent, refreshIncoming, type Note as PoolNote, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { readClient } from '../../src/chain/reads';
import { notes, notesStore, saveNotes, useNotes } from '../../src/privacy/notes';
import { dropPendingDeposit, privateBalances } from '../../src/privacy/flows';
import { poolAmount } from '../../src/privacy/intents';
import { usePrivacyNetwork } from '../../src/privacy/usePrivacy';
import { gType, useTheme, space } from '../../src/theme';
import { Badge, Btn, Card, ErrorState, Icon, LoadingRows, Note, Row, Screen, Section, SectionHeader, T } from '../../src/ui';
import { FeatureTag } from '../../src/ui/review';
import { NoteList, NotesGate } from '../../src/ui/privacyKit';

// What everyone can see vs what stays on the device or hidden.
const VISIBILITY: { field: string; deposit: 'public' | 'private' | 'hidden' | 'n/a'; withdraw: 'public' | 'private' | 'hidden' | 'n/a' }[] = [
  { field: 'The address you put money in from', deposit: 'public', withdraw: 'n/a' },
  { field: 'Asset and amount', deposit: 'public', withdraw: 'public' },
  { field: 'When it happens', deposit: 'public', withdraw: 'public' },
  { field: 'The address money goes out to', deposit: 'n/a', withdraw: 'public' },
  { field: 'Relayer and its fee (if used)', deposit: 'n/a', withdraw: 'public' },
  { field: 'Which deposit was yours', deposit: 'n/a', withdraw: 'hidden' },
  { field: 'Your secret note', deposit: 'private', withdraw: 'private' },
  { field: 'Your internet address (IP), to the services the app talks to', deposit: 'public', withdraw: 'public' },
];

function Cell({ v }: { v: 'public' | 'private' | 'hidden' | 'n/a' }) {
  const { g } = useTheme();
  if (v === 'n/a') return <Text style={[gType('label'), { width: 84, textAlign: 'center', color: g.text3 }]}>—</Text>;
  const map = { public: { tone: 'neutral', word: 'Everyone' }, hidden: { tone: 'good', word: 'Nobody*' }, private: { tone: 'accent', word: 'Only you' } } as const;
  const m = map[v];
  return (
    <View style={{ width: 84, alignItems: 'center' }}>
      <Badge tone={m.tone} plain>{m.word}</Badge>
    </View>
  );
}

/** Stealth addresses: get paid at a fresh one-time address. */
function StealthCard() {
  const { g } = useTheme();
  const router = useRouter();
  return (
    <Card hero>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
        <View style={{ width: 48, height: 48, borderRadius: 16, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="stealth" size={24} />
        </View>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={[gType('headline'), { color: g.text }]}>Stealth addresses</Text>
          <FeatureTag id="stealth-addresses" />
        </View>
      </View>
      <T role="bodySm" muted>Get paid at a fresh one-time address every time, so payments can't be linked to your account. The sender, token and amount stay public.</T>
      <View style={{ flexDirection: 'row', gap: space[2] }}>
        <Btn style={{ flex: 1 }} size="sm" label="Receive" icon="receive" onPress={() => router.push('/stealth')} />
        <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Send" icon="send" onPress={() => router.push('/move?kind=stealth')} />
      </View>
    </Card>
  );
}

/** Notes that landed or were spent since the last look (public chain data only). */
function useSync(net: ShieldedNetwork | null, unlocked: boolean) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!net?.deployed || busy) return;
    setBusy(true);
    try {
      const st = notesStore.get();
      if (st.status !== 'unlocked') return;
      const a = await refreshIncoming(readClient(), net, st.contents, saveNotes);
      const st2 = notesStore.get();
      const b = st2.status === 'unlocked' ? await reconcileSpent(readClient(), net, st2.contents, saveNotes) : 0;
      setMsg(a + b ? `Updated ${a + b} note${a + b === 1 ? '' : 's'} from the chain.` : `Checked at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    } catch (e) {
      setMsg(`Could not check the chain: ${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 120) : String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (unlocked && net?.deployed) void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked, net]);
  return { msg, busy, run };
}

function Pools({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const router = useRouter();
  const sync = useSync(net, true);
  const balances = privateBalances(net, c);
  const ready = c.notes.some((n) => n.chainId === net.chainId && n.status === 'unspent');
  const forget = (n: PoolNote) =>
    Alert.alert('Forget this deposit?', 'Only if it never went in: the app checks the pool first and keeps the note if the deposit is there.', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Check and forget',
        style: 'destructive',
        onPress: async () => {
          await sync.run();
          const cur = notesStore.get();
          if (cur.status === 'unlocked' && cur.contents.notes.find((x) => x.id === n.id)?.status === 'pending') await dropPendingDeposit(n.id, saveNotes);
        },
      },
    ]);
  const stale = c.notes.filter((n) => n.chainId === net.chainId && n.status === 'pending' && n.origin.kind === 'deposit' && Date.now() - n.createdAt > 30 * 60_000);
  return (
    <>
      <Card hero>
        <T role="micro" muted>
          PRIVATE BALANCE ON THIS PHONE
        </T>
        {balances.length ? (
          balances.map((b, i) => <Row key={b.pool.address} label={b.pool.label} value={poolAmount(b.unspent, b.pool)} sub={b.pending > 0n ? `+ ${poolAmount(b.pending, b.pool)} waiting to land` : undefined} last={i === balances.length - 1} />)
        ) : (
          <T role="bodySm" muted>Nothing in the pools yet. Put money in from your wallet to start.</T>
        )}
        <View style={{ flexDirection: 'row', gap: space[2] }}>
          <Btn style={{ flex: 1 }} size="sm" label="Deposit" icon="arrowDown" onPress={() => router.push('/pool/deposit')} />
          <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Withdraw" icon="send" disabled={!ready} onPress={() => router.push('/pool/withdraw')} />
        </View>
        <T role="label" muted>
          {sync.busy ? 'Checking the pools for your notes…' : (sync.msg ?? ' ')}
        </T>
      </Card>
      {needsBackup(c) && c.notes.length ? (
        <Note tone="signal" title="Back up your notes">Your notes changed since the last backup. Without them the money in the pools can't be taken out. A backup is the encrypted file, useless without your passphrase.</Note>
      ) : null}
      <View style={{ flexDirection: 'row', gap: space[2] }}>
        <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Back up" icon="download" onPress={() => router.push('/pool/backup')} />
        <Btn style={{ flex: 1 }} size="sm" kind="secondary" label="Emergency exit" icon="alert" disabled={!ready} onPress={() => router.push('/pool/exit')} />
      </View>
      <SectionHeader label="Your notes" action={sync.busy ? undefined : 'Check now'} onAction={() => void sync.run()} />
      <NoteList net={net} c={c} onPick={(n) => router.push({ pathname: '/pool/withdraw', params: { note: n.id } })} />
      {stale.map((n) => (
        <Btn key={n.id} kind="quiet" size="sm" label={`Deposit ${n.id.slice(2, 8)} never landed? Check and forget it`} onPress={() => forget(n)} />
      ))}
      <Btn kind="quiet" size="sm" icon="lock" label="Lock notes" onPress={() => notes.lock()} />
    </>
  );
}

export default function Privacy() {
  const { g } = useTheme();
  const [netL, reload] = usePrivacyNetwork();
  const state = useNotes();
  const net = netL.status === 'ok' ? netL.data : null;
  return (
    <Screen title="Privacy" kicker="PRIVACY POOLS · PRIVATE ADDRESSES" back={false} onRefresh={reload} refreshing={netL.status === 'loading'}>
      <StealthCard />
      <SectionHeader label="Privacy pools" right={<FeatureTag id="privacy-pools" />} />
      <T role="bodySm" muted>
        Put ETH or USDG into a shared pool on Robinhood Chain, then take it out later to any address. Everyone sees money going in and coming out, but not which deposit paid which withdrawal. The proof that you may take it out is made on this phone.
      </T>
      {netL.status === 'loading' || netL.status === 'idle' ? <LoadingRows rows={3} /> : null}
      {netL.status === 'error' ? <ErrorState title="Could not read the pools" body={netL.error} onRetry={reload} /> : null}
      {net && !net.deployed ? <Note tone="signal" title="Privacy pools can't be used right now">{net.notDeployedReason}</Note> : null}
      {net && net.deployed ? <NotesGate state={state}>{(c) => <Pools net={net} c={c} />}</NotesGate> : null}

      <Section label="WHO SEES WHAT" n="01">
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: space[2], paddingBottom: 4 }}>
          <T role="micro" muted style={{ width: 84, textAlign: 'center' }}>
            PUT IN
          </T>
          <T role="micro" muted style={{ width: 84, textAlign: 'center' }}>
            TAKE OUT
          </T>
        </View>
        {VISIBILITY.map((r) => (
          <View key={r.field} style={{ flexDirection: 'row', alignItems: 'center', gap: space[2], paddingVertical: 7, borderBottomWidth: 1, borderColor: g.hair }}>
            <T role="bodySm" style={{ flex: 1 }}>
              {r.field}
            </T>
            <Cell v={r.deposit} />
            <Cell v={r.withdraw} />
          </View>
        ))}
        <T role="bodySm" muted>
          * You only blend in with other people who put in the same coin and a similar amount. In a small pool, with an unusual amount, or if you take money out right after putting it in, people can still guess. Use round amounts and wait. Privacy pools make links harder to see; they do not hide everything.
        </T>
        <Note tone="dotted" title="Emergency exit">Money in a pool always has a way out. Even if the pool never approves your deposit, you can take all of it back publicly to the account that put it in. Using the emergency exit shows that money was yours.</Note>
      </Section>
    </Screen>
  );
}
