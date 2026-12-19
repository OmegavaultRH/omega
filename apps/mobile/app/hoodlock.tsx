import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { keccak256 } from 'viem';
import { HOODLOCK_DEPLOYMENTS, readErc20Metadata, readLockPlanInputs, simulateHoodLockTx, type HoodLock, type HoodLockSimulation } from '@omega/chain';
import { parseUnits, AmountError, omegaToken } from '@omega/domain';
import { formatFixed } from '@omega/design/geometry';
import { useApp, recordError } from '../src/state/store';
import { readClient, readLocks, useLoad } from '../src/chain/reads';
import { checkAddressInput } from '../src/lib/address';
import { DEMO_ADDR } from '../src/lib/demoAddresses';
import { STORE_BUILD_HIDES_TOKEN_PROMOTION } from '../src/lib/storeBuild';
import { liveOmegaFeeText } from '../src/lib/omegaFee';
import { useOmegaFee } from '../src/chain/omegaFeeLive';
import { isoUtc, parseUnlockDate, planExtend, planLock, planReady, planWithdraw, type HoodLockPlan } from '../src/lib/hoodlockPlan';
import { buildReviewedJob } from '../src/lib/reviewJob';
import { useTheme, space } from '../src/theme';
import { Btn, Choice, DemoStamp, Field, Note, Row, Screen, Section, Stamp, T, TokenIcon, TokenLogoTag } from '../src/ui';
import { Receipt } from '../src/ui/print';
import { Checks, FeatureTag, HandOff, stepFrom } from '../src/ui/review';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));
type Tok = { symbol: string; decimals: number; address?: string; name?: string | null };
type Reviewed = { plan: HoodLockPlan; sim: HoodLockSimulation; token: Tok; block?: bigint; provider: string };

// DEMO-only synthetic lock (visibly patterned addresses; never a real token or locker position).
const DEMO_NOW = BigInt(Math.floor(Date.now() / 1000));
const DEMO_LOCK: HoodLock = { id: 42n, owner: DEMO_ADDR.savings.toLowerCase() as `0x${string}`, token: DEMO_ADDR.token.toLowerCase() as `0x${string}`, amount: 2_500n * 10n ** 18n, unlockTime: DEMO_NOW - 3_600n, withdrawn: false };
const DEMO_TOKEN: Tok = { symbol: 'DEMO', decimals: 18 };

export default function HoodLockScreen() {
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ demo?: string }>();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const wallet = useApp((s) => s.wallet);
  const isDemo = mode === 'demo' || p.demo === '1';
  const account = isDemo ? (DEMO_ADDR.savings as `0x${string}`) : mode === 'watch' && watched ? (watched.address as `0x${string}`) : null;
  const [locks, reloadLocks] = useLoad(!isDemo && account ? `hl-${account}` : null, () => readLocks(account!));
  const [action, setAction] = useState<'lock' | 'manage'>('manage');
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (!account) {
    return (
      <Screen title="HoodLock" kicker="LOCK · LOCK LONGER · TAKE OUT" right={<FeatureTag id="hoodlock-actions" />}>
        <Note tone="dotted" title="Choose the wallet that owns the locks">Omega prepares and checks HoodLock steps for one wallet. Set up a wallet on this phone to lock from it, look up an address to see its locks, or try it in the demo.</Note>
        <Btn label="Set up a wallet" onPress={() => router.push('/wallet/create')} />
        <Btn kind="secondary" label="Watch an address" onPress={() => router.push('/connect')} />
        <Btn kind="secondary" label="Try in demo" onPress={() => router.replace('/hoodlock?demo=1')} />
      </Screen>
    );
  }

  const run = async (fn: () => Promise<Reviewed>) => {
    setBusy(true);
    setErr(null);
    setReviewed(null);
    try {
      setReviewed(await fn());
    } catch (e) {
      recordError(e);
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  /** Pins every read to one block, then simulates the last step (skipped while an approval is pending). */
  const reviewLock = (token: `0x${string}`, amountText: string, dateText: string) =>
    run(async () => {
      const unlock = parseUnlockDate(dateText);
      if (unlock === null) throw new Error('Unlock date must be YYYY-MM-DD or YYYY-MM-DD HH:MM (UTC)');
      if (isDemo) {
        const plan = planLock({ account, token, amount: parseUnits(amountText, 18, { locale: 'en' }), unlockTime: unlock, now: BigInt(Math.floor(Date.now() / 1000)), fee: 10n ** 14n, allowance: 0n });
        return { plan, sim: { status: 'skipped', reason: 'Demo: nothing is read or simulated.' }, token: DEMO_TOKEN, provider: 'demo' };
      }
      const rc = readClient();
      const meta = await readErc20Metadata(rc, token);
      if (meta.decimals === null || !meta.symbol) throw new Error(`token metadata unreadable: ${meta.issues.join('; ')}`);
      const amount = parseUnits(amountText, meta.decimals, { locale: 'en' });
      const r = await readLockPlanInputs(rc, account, token);
      const plan = planLock({ account, token, amount, unlockTime: unlock, now: r.blockTimestamp, fee: r.fee, allowance: r.allowance, tokenBalance: r.tokenBalance, nativeBalance: r.nativeBalance });
      const last = plan.steps[plan.steps.length - 1];
      const sim: HoodLockSimulation = plan.steps.length !== 1 || !last ? { status: 'skipped', reason: plan.steps.length > 1 ? 'The lock can be simulated only after the approval is in place.' : 'Nothing to simulate.' } : await simulateHoodLockTx(rc, account, last.tx, r.block);
      return { plan, sim, token: { symbol: meta.symbol, decimals: meta.decimals, address: token, name: meta.name }, block: r.block, provider: r.provider };
    });

  const reviewExisting = (lock: HoodLock, kind: 'extend' | 'withdraw', dateText?: string) =>
    run(async () => {
      if (isDemo) {
        const now = BigInt(Math.floor(Date.now() / 1000));
        const plan = kind === 'withdraw' ? planWithdraw(lock, account, now) : planExtend(lock, account, parseUnlockDate(dateText ?? '') ?? 0n);
        return { plan, sim: { status: 'skipped', reason: 'Demo: nothing is read or simulated.' }, token: DEMO_TOKEN, provider: 'demo' };
      }
      const rc = readClient();
      const [blk, meta] = await Promise.all([rc.client.getBlock({ blockTag: 'latest' }), readErc20Metadata(rc, lock.token)]);
      let plan: HoodLockPlan;
      if (kind === 'withdraw') plan = planWithdraw(lock, account, blk.timestamp);
      else {
        const t = parseUnlockDate(dateText ?? '');
        if (t === null) throw new Error('New unlock date must be YYYY-MM-DD or YYYY-MM-DD HH:MM (UTC)');
        plan = planExtend(lock, account, t);
      }
      const sim = plan.problems.length ? ({ status: 'skipped', reason: 'Fix the problems above first.' } as const) : await simulateHoodLockTx(rc, account, plan.steps[0]!.tx, blk.number!);
      return { plan, sim, token: { symbol: meta.symbol ?? 'token', decimals: meta.decimals ?? 0, address: lock.token, name: meta.name }, block: blk.number!, provider: rc.provider };
    });

  const activeLocks: HoodLock[] = isDemo ? [DEMO_LOCK] : locks.status === 'ok' ? locks.data.active : [];

  return (
    <Screen title="HoodLock" kicker="LOCK TOKENS · YOUR WALLET APPROVES" right={isDemo ? <DemoStamp /> : <FeatureTag id="hoodlock-actions" />}>
      <Row label="Locker" value={`${short(HOODLOCK_DEPLOYMENTS[4663]!.address)} · RobinhoodLocker`} sub="HoodLock's own contract on Robinhood Chain. Omega adds nothing in between. A new lock carries the Omega fee, read live from Omega's fee table and shown on the review." />
      <Row label="Wallet" value={isDemo ? `${short(account)} (demo address)` : `${short(account)} (${wallet?.accounts.some((a) => a.address.toLowerCase() === account.toLowerCase()) ? 'your wallet on this phone' : 'view only'})`} last />
      <Choice label="HoodLock action" value={action} options={[{ key: 'manage', label: 'My locks' }, { key: 'lock', label: 'New lock' }]} onChange={(k) => { setAction(k); setReviewed(null); setErr(null); }} />

      {action === 'manage' ? (
        <Section label="YOUR LOCKS" n="01">
          {!isDemo && (locks.status === 'loading' || locks.status === 'idle') ? (
            <T role="bodySm" muted>
              Loading locks…
            </T>
          ) : !isDemo && locks.status === 'error' ? (
            <>
              <Note tone="signal" title="Couldn't load">{locks.error}</Note>
              <Btn kind="secondary" label="Retry" onPress={reloadLocks} />
            </>
          ) : activeLocks.length === 0 ? (
            <Row label="Active locks" value="None" last />
          ) : (
            activeLocks.map((l) => <LockCard key={l.id.toString()} lock={l} demo={isDemo} busy={busy} onWithdraw={() => reviewExisting(l, 'withdraw')} onExtend={(d) => reviewExisting(l, 'extend', d)} />)
          )}
        </Section>
      ) : (
        <NewLock busy={busy} demo={isDemo} onReview={reviewLock} />
      )}

      {busy ? <ActivityIndicator color={c.ink} /> : null}
      {err ? <Note tone="signal" title="Couldn't prepare this">{`${err}. Nothing was created.`}</Note> : null}
      {reviewed ? <Review r={reviewed} demo={isDemo} /> : null}
    </Screen>
  );
}

function LockCard({ lock, busy, onWithdraw, onExtend, demo }: { lock: HoodLock; busy: boolean; onWithdraw: () => void; onExtend: (date: string) => void; demo?: boolean }) {
  const { c } = useTheme();
  const [date, setDate] = useState('');
  // The token's own symbol and name (read on chain), so the picture's look-alike check can compare them with known tokens.
  const [meta] = useLoad(demo ? null : `lock-token-${lock.token}`, () => readErc20Metadata(readClient(), lock.token));
  const tok = demo ? DEMO_TOKEN : meta.status === 'ok' && meta.data.symbol ? { symbol: meta.data.symbol, name: meta.data.name, decimals: meta.data.decimals } : null;
  const unlocked = lock.unlockTime <= BigInt(Math.floor(Date.now() / 1000));
  return (
    <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[4], gap: space[2] } as object}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
          <TokenIcon symbol={tok?.symbol ?? 'Token'} name={tok?.name ?? null} address={lock.token} size={28} />
          <T role="label">{`${tok ? `${tok.symbol} · ` : ''}Lock #${lock.id.toString()}`}</T>
        </View>
        <Stamp tone={unlocked ? 'outline' : 'inverse'}>{unlocked ? 'READY TO TAKE OUT' : `UNTIL ${isoUtc(lock.unlockTime).slice(0, 10)}`}</Stamp>
      </View>
      <Row label="Token" value={tok ? `${tok.symbol} · ${short(lock.token)}` : short(lock.token)} accessory={tok ? <TokenLogoTag symbol={tok.symbol} name={tok.name ?? null} address={lock.token} /> : undefined} />
      <Row label="Amount" value={tok && tok.decimals !== null && tok.decimals !== undefined ? `${formatFixed(lock.amount, tok.decimals, Math.min(tok.decimals, 6)).text} ${tok.symbol}` : `${lock.amount.toString()} (smallest units)`} last />
      <Btn kind="secondary" label="Take tokens out" disabled={busy} hint={unlocked ? 'The full amount goes back to the lock owner. You\'ll see every detail first.' : 'Not unlocked yet. Nobody can take tokens out early.'} onPress={onWithdraw} />
      <Field label="NEW UNLOCK DATE (UTC, YYYY-MM-DD)" placeholder="2027-06-30" autoCapitalize="none" value={date} onChangeText={setDate} hint="Only later dates. A lock can never be shortened." />
      <Btn kind="quiet" label="Lock for longer" disabled={busy || !date} onPress={() => onExtend(date)} />
    </View>
  );
}

function NewLock({ busy, demo, onReview }: { busy: boolean; demo: boolean; onReview: (token: `0x${string}`, amount: string, date: string) => void }) {
  // Prefilled with the official $OMEGA once it has launched (packages/domain/src/omegaToken.ts), except in the store
  // build, which never suggests a token to lock (src/lib/storeBuild.ts).
  const [token, setToken] = useState(demo ? DEMO_ADDR.token : STORE_BUILD_HIDES_TOKEN_PROMOTION ? '' : (omegaToken(4663)?.address ?? ''));
  const [amount, setAmount] = useState(demo ? '100' : '');
  const [date, setDate] = useState('');
  const t = checkAddressInput(token);
  let amountErr: string | null = null;
  try {
    if (amount && parseUnits(amount, 18, { locale: 'en' }) === 0n) amountErr = 'Enter an amount above zero.';
  } catch (e) {
    amountErr = e instanceof AmountError ? e.message : 'Invalid amount.';
  }
  return (
    <Section label="NEW LOCK" n="01">
      <Field label="TOKEN ON ROBINHOOD CHAIN" placeholder="0x…" autoCapitalize="none" value={token} onChangeText={setToken} error={token && !t.ok ? 'That isn\'t a valid address.' : null} />
      <Field label="AMOUNT" keyboardType="decimal-pad" value={amount} onChangeText={setAmount} error={amount ? amountErr : null} />
      <Field label="UNLOCK DATE (UTC, YYYY-MM-DD OR YYYY-MM-DD HH:MM)" placeholder="2027-06-30" autoCapitalize="none" value={date} onChangeText={setDate} error={date && parseUnlockDate(date) === null ? 'Use YYYY-MM-DD or YYYY-MM-DD HH:MM.' : null} />
      <Note tone="dotted">A lock can't be undone or shortened. You'll see all the terms before anything opens in your wallet.</Note>
      <Btn label="Check lock details" disabled={busy || !t.ok || !amount || !!amountErr || parseUnlockDate(date) === null} hint={demo ? 'Demo: pretend token, nothing is loaded.' : 'Checks the fee, your balance and spending permission, then does a dry run. Nothing is sent.'} onPress={() => t.ok && onReview(t.address, amount, date)} />
    </Section>
  );
}

function Review({ r, demo }: { r: Reviewed; demo: boolean }) {
  const watched = useApp((s) => s.watch);
  const owner = (watched?.address ?? null) as `0x${string}` | null;
  const { plan, sim } = r;
  const lockFee = useOmegaFee('HOODLOCK_LOCK');
  const fmt = (x: bigint) => `${formatFixed(x, r.token.decimals, Math.min(r.token.decimals, 6)).text} ${r.token.symbol}`;
  const checks = [
    { label: 'We double-checked the transaction matches the terms below', ok: plan.decodedMatches, detail: plan.steps.map((s) => s.id).join(' → ') || 'nothing built' },
    { label: 'Any spending permission is for exactly this amount', ok: true, detail: plan.steps.some((s) => s.id === 'approve') ? 'permission for this exact amount only' : 'no permission needed' },
    ...plan.problems.map((p) => ({ label: p.text, ok: false, detail: p.code })),
    sim.status === 'ok' ? { label: 'Dry run worked', ok: true, detail: `block ${sim.block}${sim.returnedId !== undefined ? ` · new lock id ${sim.returnedId}` : ''}` } : sim.status === 'reverted' ? { label: 'Dry run failed', ok: false, detail: sim.reason } : { label: 'Dry run skipped', ok: true, detail: sim.reason },
  ];
  const ready = planReady(plan) && sim.status !== 'reverted';
  const t = plan.terms;
  return (
    <Section label="CHECK BEFORE YOU APPROVE" n="02">
      {r.token.address ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
          <TokenIcon symbol={r.token.symbol} name={r.token.name ?? null} address={r.token.address} size={32} />
          <View style={{ flex: 1, gap: 2 }}>
            <T role="label">{r.token.symbol}</T>
            <T role="micro" muted selectable keepCase>{r.token.address}</T>
            <TokenLogoTag symbol={r.token.symbol} name={r.token.name ?? null} address={r.token.address} />
          </View>
        </View>
      ) : null}
      <Receipt
        title={plan.action === 'lock' ? 'Lock in HoodLock' : plan.action === 'extend' ? `Extend lock #${t.lockId}` : `Take out lock #${t.lockId}`}
        state="review"
        demo={demo}
        rows={[
          { label: 'Network', value: 'Robinhood Chain · 4663' },
          { label: 'Locker', value: short(t.locker) },
          ...(t.amount !== undefined ? [{ label: 'Amount', value: fmt(t.amount), strong: true }] : []),
          ...(t.previousUnlockTime !== undefined ? [{ label: 'Current unlock date', value: isoUtc(t.previousUnlockTime) }] : []),
          { label: plan.action === 'withdraw' ? 'Unlocked on' : 'Unlock date', value: isoUtc(t.unlockTime), strong: plan.action !== 'withdraw' },
          { label: 'HoodLock fee', value: `${formatFixed(t.feeWei, 18, 6).text} ETH` },
          { label: 'Omega fee', value: plan.action === 'lock' && t.amount !== undefined ? liveOmegaFeeText(lockFee, 'HOODLOCK_LOCK', t.amount, fmt) : 'None (no Omega fee to extend or take out)' },
          { label: 'Steps', value: plan.steps.map((s) => s.id).join(' → ') || '—' },
          ...(plan.steps.length ? [{ label: 'Data fingerprint (calldata hash)', value: short(keccak256(plan.steps[plan.steps.length - 1]!.tx.data)) }] : []),
          { label: 'Checked at', value: r.block !== undefined ? `block ${r.block} · ${r.provider}` : 'demo, not loaded' },
        ]}
        footer="PUBLIC · EVERYONE CAN SEE THE LOCK, AMOUNT AND UNLOCK DATE"
      >
        {t.statements.map((s) => (
          <T key={s} role="bodySm">
            · {s}
          </T>
        ))}
        {t.warnings.map((w) => (
          <Note key={w} tone="signal" title="Warning">
            {w}
          </Note>
        ))}
        <Checks checks={checks} />
      </Receipt>
      <HandOff
        ready={ready && !demo}
        why={demo ? 'DEMO · NOTHING CAN BE SENT' : undefined}
        steps={demo || !owner ? undefined : plan.steps.map((st) => stepFrom(st.title, st.id === 'approve' ? 'approve' : plan.jobKind, owner, st.tx, { chainId: 4663, assetId: plan.material.assetId, amountRaw: plan.material.amountRaw }))}
        omegaFee={plan.action === 'lock' && t.amount !== undefined ? liveOmegaFeeText(lockFee, 'HOODLOCK_LOCK', t.amount, fmt) : 'None'}
        buildJob={() => buildReviewedJob({ kind: plan.jobKind, material: plan.material, simulatedBlock: sim.status === 'skipped' ? (r.block ?? 0n) : sim.block, now: Date.now() })} />
    </Section>
  );
}
