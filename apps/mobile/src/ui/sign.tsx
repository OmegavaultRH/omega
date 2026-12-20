/**
 * Review-and-sign sheet for the built-in wallet. Every transaction the phone signs goes through here:
 *   prepare (nonce, gas, fees) → simulate at the latest block → the user reads the review → hold to sign
 *   (Face ID / fingerprint, or the password) → broadcast → live status until the receipt.
 * The sheet never signs a stale review (45 s) or one whose simulation failed.
 */
import { useEffect, useMemo, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { formatEther, keccak256 } from 'viem';
import { explorerTxUrl } from '@omega/chain';
import { analyzeTransaction, type AnalysisReport } from '@omega/security';
import { useApp } from '../state/store';
import { finalityTick } from '../platform/haptics';
import { gType, space, useTheme } from '../theme';
import { prepareTx, signAndSend, PREPARED_TTL_MS, type PreparedTx, type SendProgress, type TxIntent } from '../wallet/tx';
import { Badge, Btn, Card, Field, HoldButton, Icon, Note, Pulse, Row, Sheet, Shimmer, T, Toggle, TokenIcon } from './index';

const CHAIN_NAME: Record<number, string> = { 4663: 'Robinhood Chain', 1: 'Ethereum', 46630: 'Robinhood Chain testnet' };
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const eth = (wei: bigint, dp = 6) => {
  const s = formatEther(wei);
  const [i, f = ''] = s.split('.');
  return f ? `${i}.${f.slice(0, dp).replace(/0+$/, '') || '0'}` : i!;
};

export interface SignSheetProps {
  visible: boolean;
  onClose: () => void;
  intent: TxIntent | null;
  /** What the user gets / gives, in plain words (shown above the technical rows). */
  summary?: { label: string; value: string; strong?: boolean }[];
  /** Omega fee line, always shown (even "none yet"). */
  omegaFee?: string;
  onDone?: (p: SendProgress) => void;
  /** Called as soon as the transaction is broadcast (before the receipt), so a caller can keep its hash right away. */
  onSent?: (p: Extract<SendProgress, { stage: 'sent' }>) => void;
}

export function SignSheet({ visible, onClose, intent, summary = [], omegaFee, onDone, onSent }: SignSheetProps) {
  const { g } = useTheme();
  const router = useRouter();
  const wallet = useApp((s) => s.wallet);
  const [prep, setPrep] = useState<PreparedTx | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [usePw, setUsePw] = useState(false);
  const [progress, setProgress] = useState<SendProgress | null>(null);
  const [now, setNow] = useState(Date.now());

  const load = () => {
    if (!intent) return;
    setPrep(null);
    setErr(null);
    setProgress(null);
    prepareTx(intent).then(setPrep, (e: unknown) => setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e)));
  };
  useEffect(() => {
    if (visible) {
      load();
      setAck(false);
    } else {
      setPw('');
      setUsePw(false);
    }
  }, [visible, intent]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!visible) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [visible]);

  const book = useApp((s) => s.addressBook);
  const [ack, setAck] = useState(false);
  // Omega's transaction screening (@omega/security), on this phone: decode, known risks, the simulation result.
  const report: AnalysisReport | null = useMemo(() => {
    if (!intent) return null;
    try {
      return analyzeTransaction({ from: intent.from, to: intent.to, ...(intent.data ? { data: intent.data } : {}), value: intent.value ?? 0n }, { chainId: intent.chainId, walletChainId: intent.chainId, addressBook: book, now: Date.now() });
    } catch {
      return null;
    }
  }, [intent, book]);
  const highRisk = !!report && report.verdict === 'high_risk';
  const account = wallet?.accounts.find((a) => intent && a.address.toLowerCase() === intent.from.toLowerCase());
  const bio = !!wallet?.biometric && !usePw;
  const stale = prep ? now - prep.preparedAt > PREPARED_TTL_MS : false;
  const left = prep ? Math.max(0, Math.ceil((PREPARED_TTL_MS - (now - prep.preparedAt)) / 1000)) : 0;
  const busy = progress?.stage === 'signing';
  const done = progress && progress.stage !== 'signing';

  const sign = async () => {
    if (!prep) return;
    const out = await signAndSend(prep, bio ? { biometric: true } : { password: pw }, (s) => {
      setProgress(s);
      if (s.stage === 'sent') onSent?.(s);
      if (s.stage === 'confirmed') finalityTick();
    });
    setPw('');
    if (out.stage === 'failed' && !out.hash) setProgress(out);
    onDone?.(out);
  };

  return (
    <Sheet visible={visible} onClose={onClose} title={done ? (progress.stage === 'confirmed' ? 'Confirmed' : progress.stage === 'sent' ? 'Sent' : 'Not sent') : intent?.title ?? 'Review'}>
      {!intent ? null : !account ? (
        <Note tone="signal" title="This address is not in your wallet">Only accounts of the wallet on this phone can sign. Nothing was signed.</Note>
      ) : progress && progress.stage !== 'signing' ? (
        <Outcome p={progress} chainId={intent.chainId} onClose={onClose} onActivity={() => { onClose(); router.push('/activity'); }} />
      ) : (
        <>
          {summary.length ? (
            <Card>
              {summary.map((r, i) => (
                <Row key={r.label} label={r.label} value={r.value} last={i === summary.length - 1} />
              ))}
            </Card>
          ) : null}
          <Card>
            <Row label="Network" value={`${CHAIN_NAME[intent.chainId] ?? 'Chain'} · ${intent.chainId}`} />
            <Row label="From" value={`${account.label} · ${short(intent.from)}`} />
            <Row label="To (contract or person)" value={intent.to} />
            <Row label="ETH sent" value={`${eth(intent.value ?? 0n)} ETH`} accessory={<TokenIcon symbol="ETH" address="native" chainId={intent.chainId} size={20} />} />
            <Row label="Data fingerprint" value={intent.data && intent.data !== '0x' ? short(keccak256(intent.data)) : 'None (plain transfer)'} />
            <Row label="Omega fee" value={omegaFee ?? 'None'} />
            {prep ? (
              <>
                <Row label="Network fee (at most)" value={`${eth(prep.maxNetworkFee, 7)} ETH`} sub={`Gas ${prep.gas.toString()} · nonce ${prep.nonce}`} accessory={<TokenIcon symbol="ETH" address="native" chainId={intent.chainId} size={20} />} />
                <Row label="Tested at block" value={`#${prep.block.toLocaleString('en-US')}`} last />
              </>
            ) : err ? null : (
              <View style={{ gap: 8, paddingTop: 10 }}>
                <Shimmer width="70%" />
                <Shimmer width="40%" />
              </View>
            )}
          </Card>
          {report ? (
            <Card style={{ gap: space[2] }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="shield" size={18} color={report.verdict === 'no_known_risk' ? g.good : report.verdict === 'high_risk' ? g.bad : g.warn} />
                <Text style={[gType('headline'), { color: g.text, flex: 1, fontSize: 15 }]}>{report.verdictText}</Text>
                {report.decoded?.functionName ? <Badge tone="neutral" plain>{report.decoded.functionName}</Badge> : null}
              </View>
              {report.findings.filter((f) => f.severity !== 'info').map((f, i) => (
                <Note key={f.id} tone={f.severity === 'high' || f.severity === 'critical' ? 'signal' : 'dotted'} n={i + 1} title={f.title}>
                  {f.explanation}
                </Note>
              ))}
              {report.caveat ? <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]}>{report.caveat}</Text> : null}
              {highRisk ? <Toggle label="I understand the risk and still want to sign" value={ack} onChange={setAck} /> : null}
            </Card>
          ) : null}
          {err ? <Note tone="bad" title="Could not prepare this">{err}</Note> : null}
          {prep ? (
            prep.simulation.ok ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Badge tone="good" icon="check">
                  Test run passed
                </Badge>
                <Text style={[gType('label'), { color: stale ? g.bad : g.text3, fontWeight: '500' }]}>{stale ? 'Out of date' : `Valid for ${left} s`}</Text>
              </View>
            ) : (
              <Note tone="signal" n={1} title="This would fail, so it can't be signed">{prep.simulation.reason}</Note>
            )
          ) : null}
          {progress?.stage === 'signing' ? (
            <Card>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Pulse />
                <T role="label">Signing on this phone and sending…</T>
              </View>
            </Card>
          ) : null}
          {prep && prep.simulation.ok ? (
            stale ? (
              <Btn label="Check again" icon="activity" onPress={load} />
            ) : (
              <View style={{ gap: space[2] }}>
                {!bio ? <Field label="Wallet password" secureTextEntry value={pw} onChangeText={setPw} mono={false} textContentType="password" autoComplete="off" importantForAutofill="no" /> : null}
                <HoldButton icon={bio ? 'face' : 'key'} label={bio ? 'Hold to sign with Face ID' : 'Hold to sign'} disabled={busy || (!bio && pw.length < 10) || (highRisk && !ack)} onConfirm={sign} />
                {wallet?.biometric ? <Btn kind="quiet" size="sm" label={usePw ? 'Use Face ID / fingerprint' : 'Use password instead'} onPress={() => setUsePw((v) => !v)} /> : null}
                <Text style={[gType('label'), { color: g.text3, fontWeight: '400', textAlign: 'center' }]}>Signed on this phone. Your key never leaves it. Once sent, it can't be undone.</Text>
              </View>
            )
          ) : null}
        </>
      )}
    </Sheet>
  );
}

function Outcome({ p, chainId, onClose, onActivity }: { p: SendProgress; chainId: number; onClose: () => void; onActivity: () => void }) {
  const { g } = useTheme();
  const hash = 'hash' in p ? p.hash : undefined;
  const url = hash ? explorerTxUrl(chainId, hash) : undefined;
  const icon = p.stage === 'confirmed' ? 'check' : p.stage === 'sent' ? 'clock' : 'alert';
  const col = p.stage === 'confirmed' ? g.good : p.stage === 'sent' ? g.info : g.bad;
  return (
    <View style={{ gap: space[3], alignItems: 'stretch' }}>
      <View style={{ alignItems: 'center', gap: space[2], paddingVertical: space[3] }}>
        <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: p.stage === 'confirmed' ? g.goodBg : p.stage === 'sent' ? g.infoBg : g.badBg, alignItems: 'center', justifyContent: 'center' }}>
          {p.stage === 'sent' ? <Pulse size={14} /> : <Icon name={icon} size={30} color={col} strokeWidth={2.2} />}
        </View>
        <T role="heading" style={{ textAlign: 'center' }}>
          {p.stage === 'confirmed' ? `Confirmed in block #${p.block.toLocaleString('en-US')}` : p.stage === 'sent' ? 'Sent · waiting to confirm' : 'Not completed'}
        </T>
        {p.stage === 'failed' ? <T role="bodySm" muted style={{ textAlign: 'center' }}>{p.reason}</T> : null}
      </View>
      {hash ? (
        <Card>
          <Row label="Transaction" value={hash} last />
        </Card>
      ) : null}
      {url ? <Btn kind="secondary" icon="link" label="Open in explorer" onPress={() => Linking.openURL(url)} /> : null}
      <Btn kind="secondary" label="See in Activity" onPress={onActivity} />
      <Btn label="Done" onPress={onClose} />
    </View>
  );
}

/** Shown where signing needs a wallet and none is set up. */
export function NeedWallet({ action = 'sign this' }: { action?: string }) {
  const router = useRouter();
  const wallet = useApp((s) => s.wallet);
  if (wallet) {
    return <Note tone="dotted" title="Switch to your wallet">You're looking at an address that isn't in this phone's wallet, so the phone can't {action}. Pick one of your accounts in Wallet.</Note>;
  }
  return (
    <Card>
      <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
        <Icon name="wallet" size={22} />
        <View style={{ flex: 1 }}>
          <T role="label">Set up a wallet to {action}</T>
          <T role="bodySm" muted>Create a new wallet or import yours. Keys stay encrypted on this phone.</T>
        </View>
      </View>
      <View style={{ flexDirection: 'row', gap: space[2] }}>
        <Btn style={{ flex: 1 }} label="Create" size="sm" onPress={() => router.push('/wallet/create')} />
        <Btn style={{ flex: 1 }} kind="secondary" size="sm" label="Import" onPress={() => router.push('/wallet/import')} />
      </View>
    </Card>
  );
}
