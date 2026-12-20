import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { erc20Abi, keccak256 } from 'viem';
import { bridgeTokenPair, resolveOmegaFee, CANONICAL_BRIDGE_INFO, canonicalBridgeDeployment, observeDeposit, observeWithdrawalClaim, parentAccountHasCode, PARTNER_BRIDGES, quoteEthRetryableGas, type DepositObservation, type ResolvedOmegaFee, type WithdrawalClaimObservation } from '@omega/chain';
import { parseUnits, AmountError } from '@omega/domain';
import { formatFixed } from '@omega/design/geometry';
import { useApp, recordError, saveBridgeRecord, getState } from '../src/state/store';
import { parentReadClient, readClient, readClientFor } from '../src/chain/reads';
import { checkBridgeRecord, keepSentTransfer, useBridgeRecordRefresh } from '../src/chain/officialBridgeLive';
import { DEMO_ADDR } from '../src/lib/demoAddresses';
import { assetDecimals, assetsFor, bestRoute, compareRoutes, depositSummary, describeDepositItem, describeWithdrawal, destinationsFrom, fmtSecs, isTxHash, partnerSpender, reviewPartnerDeposit, routesForAccount, withdrawalPhase, withdrawalSummary, type BridgeAsset, type PartnerReview, type RouteRow } from '../src/lib/bridgeRoutes';
import { challengeSeconds, depositNeedsGas, markClaimConfirmed, markClaimFailed, markClaimSent, planOfficialDeposit, planOfficialWithdraw, RECORD_WORD, timeLeftText, type BridgeRecord, type OfficialPlan } from '../src/lib/officialBridge';
import { FEE_READ_FAILED, liveOmegaFeeText } from '../src/lib/omegaFee';
import { buildReviewedJob } from '../src/lib/reviewJob';
import { useTheme, space } from '../src/theme';
import { Btn, Choice, Field, Hatch, Icon, Note, Pulse, Row, Screen, Section, Stamp, T, TokenIcon } from '../src/ui';
import { verifiedBySymbol } from '../src/lib/tokenLogo';
import { Receipt } from '../src/ui/print';
import { Checks, FeatureTag, HandOff, stepFrom, type SignStep } from '../src/ui/review';

type Tab = 'routes' | 'withdraw' | 'deposit';
const PHASES: { state: string; label: string }[] = [
  { state: 'source_submitted', label: 'Sent from Robinhood Chain' },
  { state: 'source_finalized', label: 'Confirmed on Robinhood Chain' },
  { state: 'relaying', label: 'Safety waiting period (about 6.4 days)' },
  { state: 'claim_required', label: 'Collect on Ethereum (you approve)' },
  { state: 'destination_submitted', label: 'Collecting on Ethereum' },
  { state: 'destination_finalized', label: 'Arrived on Ethereum' },
];
const CHAIN_NAME: Record<number, string> = { 4663: 'Robinhood Chain', 1: 'Ethereum', 8453: 'Base', 42161: 'Arbitrum One', 10: 'OP Mainnet' };
/** A withdrawal through Omega's official-bridge contract: ETH, or token base units (decimals not known here). */
/** Picture of a fixed bridge asset (verified list, by its address on that chain); a letter when it isn't listed there. */
function AssetIcon({ chainId, symbol, size = 20 }: { chainId: number; symbol: string; size?: number }) {
  const t = verifiedBySymbol(chainId, symbol);
  return <TokenIcon symbol={symbol} {...(t ? { address: t.address, name: t.name } : {})} chainId={chainId} size={size} />;
}

const omegaWithdrawAmount = (v: bigint, l1Token: string) => (/^0x0{40}$/i.test(l1Token) ? `${formatFixed(v, 18, 6).text} ETH` : `${v.toString()} token units (${l1Token.slice(0, 6)}…${l1Token.slice(-4)})`);
const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const OUTBOX = canonicalBridgeDeployment(4663)?.l1.outbox;

export default function Bridge() {
  const p = useLocalSearchParams<{ tab?: Tab }>();
  const [tab, setTab] = useState<Tab>(p.tab === 'withdraw' || p.tab === 'deposit' ? p.tab : 'routes');
  const [trackHash, setTrackHash] = useState<string>('');
  useBridgeRecordRefresh();
  const track = (dir: 'withdraw' | 'deposit', hash: string) => {
    setTrackHash(hash);
    setTab(dir);
  };
  return (
    <Screen title="Bridge" kicker="MOVE MONEY BETWEEN NETWORKS" right={<FeatureTag id="partner-bridges" />}>
      <OfficialTransfers onTrack={track} />
      <Choice label="Bridge section" value={tab} options={[{ key: 'routes', label: 'Move money' }, { key: 'withdraw', label: 'Track: to Ethereum' }, { key: 'deposit', label: 'Track: from Ethereum' }]} onChange={setTab} />
      {tab === 'routes' ? <Routes /> : tab === 'withdraw' ? <Withdrawals key={`w-${trackHash}`} initialHash={trackHash} /> : <Deposits key={`d-${trackHash}`} initialHash={trackHash} />}
    </Screen>
  );
}

// ------------------------------------------------------------------------------------------------ routes

function Routes() {
  const { c } = useTheme();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const account = mode === 'watch' && watched ? (watched.address as `0x${string}`) : null;
  const [dir, setDir] = useState<'out' | 'in'>('out');
  const origin = dir === 'out' ? 4663 : 1;
  const dests = destinationsFrom(origin);
  const [dest, setDest] = useState<number>(dests[0]!.chainId);
  const assets = assetsFor(origin);
  const [asset, setAsset] = useState<BridgeAsset>('ETH');
  const [amountText, setAmountText] = useState('0.1');
  const [rows, setRows] = useState<RouteRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ row: RouteRow; r: PartnerReview } | null>(null);
  const [official, setOfficial] = useState<{ amount: bigint; dir: 'out' | 'in' } | null>(null);
  // One stable list per review: the sign sheet re-prepares when its transaction changes, and this screen re-renders every second.
  const reviewSteps = useMemo(() => (review && account ? partnerSteps(review, account) : undefined), [review, account]);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    setDest(destinationsFrom(origin)[0]!.chainId);
    if (!assetsFor(origin).includes(asset)) setAsset('ETH');
    setRows(null);
    setReview(null);
    setOfficial(null);
  }, [origin]); // eslint-disable-line react-hooks/exhaustive-deps

  const dec = assetDecimals(asset);
  let amount: bigint | null = null;
  let amountErr: string | null = null;
  try {
    amount = parseUnits(amountText, dec, { locale: 'en' });
    if (amount === 0n) amountErr = 'Enter an amount above zero.';
  } catch (e) {
    amountErr = e instanceof AmountError ? e.message : 'Invalid amount.';
  }
  let pairErr: string | null = null;
  try {
    bridgeTokenPair({ originChainId: origin, destinationChainId: dest, asset });
  } catch (e) {
    pairErr = errText(e);
  }
  // Quotes need a depositor and a recipient. Without a watched address, a synthetic placeholder is used for the quote only.
  const who = account ?? (DEMO_ADDR.placeholder as `0x${string}`);
  const best = rows ? bestRoute(rows) : null;
  const fmt = (x: bigint) => `${formatFixed(x, dec, Math.min(dec, 6)).text} ${asset}`;

  return (
    <>
      <Section label="WHAT TO MOVE" n="01">
        <Choice label="Direction" value={dir} options={[{ key: 'out', label: 'Out of Robinhood Chain' }, { key: 'in', label: 'Into Robinhood Chain' }]} onChange={setDir} />
        {dests.length > 1 ? <Choice label="Destination" value={String(dest)} options={dests.map((d) => ({ key: String(d.chainId), label: d.name }))} onChange={(k) => { setDest(Number(k)); setRows(null); setReview(null); }} /> : <Row label="Destination" value={CHAIN_NAME[dest] ?? String(dest)} mono={false} />}
        <Choice label="Asset" value={asset} options={assets.map((a) => ({ key: a, label: a }))} onChange={(k) => { setAsset(k); setRows(null); setReview(null); }} />
        <Row label="Moving" value={asset} accessory={<AssetIcon chainId={origin} symbol={asset} />} />
        <Field label={`AMOUNT (${asset})`} keyboardType="decimal-pad" value={amountText} onChangeText={(t) => { setAmountText(t); setRows(null); setReview(null); }} error={amountErr ?? pairErr} />
        <Row label="Goes to" value={account ? `${short(account)} (same address)` : 'No wallet connected · prices use a sample address'} mono={false} last />
        <Btn
          label={busy ? 'Comparing…' : rows ? 'Compare again' : 'Compare options'}
          hint="Shows cost and time for each way to move your money. No wallet needed, nothing is sent."
          disabled={busy || !amount || !!amountErr || !!pairErr}
          onPress={async () => {
            setBusy(true);
            setErr(null);
            setReview(null);
            setOfficial(null);
            try {
              // Omega fees, read live from the deployed fee table on the origin chain (Across, official bridge, and Relay
              // through the Omega Relay contract once deployed). A failed read adds no fee; nothing is guessed.
              const rc = readClientFor(origin);
              const fee = (p: 'BRIDGE_ACROSS' | 'BRIDGE_OFFICIAL' | 'BRIDGE_FAST') => resolveOmegaFee(rc, p).catch(() => null);
              const [across, official, fast, code] = await Promise.all([fee('BRIDGE_ACROSS'), fee('BRIDGE_OFFICIAL'), fee('BRIDGE_FAST'), account ? rc.client.getCode({ address: account }).catch(() => undefined) : Promise.resolve(undefined)]);
              const all = await compareRoutes({ originChainId: origin, destinationChainId: dest, asset, amount: amount!, depositor: who, recipient: who }, { omega: { across, official, fast } });
              // A smart-contract account may have another owner on the other chain: no Relay route for it.
              setRows(routesForAccount(all, code));
            } catch (e) {
              recordError(e);
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        {busy ? <ActivityIndicator color={c.ink} /> : null}
        {err ? <Note tone="signal" title="Couldn't compare">{err}</Note> : null}
      </Section>

      {rows ? (
        <Section label="YOUR OPTIONS" n="02">
          {rows.map((r) => (
            <View key={r.id} style={{ borderRadius: 16, backgroundColor: r === best ? c.lens : c.paperSunk, boxShadow: r === best ? `inset 0 0 0 1.5px ${c.ink}` : undefined, padding: space[3], gap: 4 } as object}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space[2] }}>
                <T role="label">{r.name}</T>
                <Stamp tone={r.status === 'ok' ? (r === best ? 'inverse' : 'outline') : 'dotted'}>{r.status === 'ok' ? (r === best ? 'YOU GET THE MOST' : 'PRICE READY') : r.status === 'refused' ? 'REFUSED' : 'UNAVAILABLE'}</Stamp>
              </View>
              <Row label="How it works" value={r.trustModel} mono={false} />
              {r.status === 'ok' ? (
                <>
                  <Row label="You receive" value={r.receive !== null ? fmt(r.receive) : '—'} />
                  <Row label="Middleman fee" value={r.fee !== null ? fmt(r.fee) : 'None (network fee only)'} />
                  <Row label="Omega fee" value={r.omegaFeeText} mono={false} />
                  <Row label="Time" value={r.eta} mono={false} last />
                  <T role="bodySm" muted>
                    {r.trustText} {r.feeText}
                  </T>
                  {r.id === 'canonical' ? (
                    <Btn
                      kind="secondary"
                      label="Use the official bridge"
                      disabled={!account}
                      hint={!account ? 'Pick one of your wallet accounts first, so we can prepare and check it.' : dir === 'out' ? `Prepares the move to Ethereum. After the waiting period (${fmtSecs(challengeSeconds())}) you collect it on Ethereum from this phone.` : 'Prepares the move from Ethereum. It usually arrives in about 10 minutes.'}
                      onPress={() => {
                        setReview(null);
                        setOfficial({ amount: amount!, dir });
                      }}
                    />
                  ) : (
                    <Btn
                      kind="secondary"
                      label="Check this option"
                      disabled={!account || (r.across ?? r.relay)!.expiresAt <= now}
                      hint={!account ? 'Look up the address that would send, so we can prepare and check it.' : (r.across ?? r.relay)!.expiresAt <= now ? 'Price expired. Compare again.' : `Prepares the ${r.name} transfer and checks it matches what you asked for.`}
                      onPress={async () => {
                        setErr(null);
                        try {
                          const pair = bridgeTokenPair({ originChainId: origin, destinationChainId: dest, asset });
                          const spender = partnerSpender(r);
                          const allowance = spender ? await readClientFor(origin).client.readContract({ address: pair.inputToken, abi: erc20Abi, functionName: 'allowance', args: [account!, spender] }) : undefined;
                          setOfficial(null);
                          setReview({ row: r, r: reviewPartnerDeposit(r, account!, allowance) });
                        } catch (e) {
                          setErr(errText(e));
                        }
                      }}
                    />
                  )}
                </>
              ) : (
                <T role="bodySm" muted>
                  {r.reason}
                </T>
              )}
            </View>
          ))}
          <T role="micro" muted>
            {`PRICES FROM ${new Date().toISOString().slice(11, 19)} UTC · FAST OPTIONS EXPIRE IN 30–60 S · ${PARTNER_BRIDGES.filter((b) => b.status === 'blocked').map((b) => b.name).join(', ') || 'NO OTHER BRIDGE'} NOT OFFERED`}
          </T>
        </Section>
      ) : null}

      {official && account ? <OfficialReview key={`${official.dir}-${official.amount}`} account={account} amount={official.amount} dir={official.dir} /> : null}

      {review ? (
        <Section label={`CHECK · ${review.row.name.toUpperCase()} TRANSFER`} n="03">
          <Receipt
            title={`${review.row.name} transfer`}
            state={review.r.quote.expiresAt <= now ? 'unknown' : 'review'}
            rows={[
              { label: 'From', value: `${CHAIN_NAME[origin]} · ${short(account!)}` },
              { label: 'To', value: `${CHAIN_NAME[dest]} · ${short(account!)}` },
              { label: 'Amount', value: fmt(BigInt(review.r.material.amountRaw)), strong: true },
              { label: 'You get (about)', value: review.row.receive !== null ? fmt(review.row.receive) : '—' },
              { label: 'Omega fee', value: review.row.omegaFeeText },
              { label: 'Contract', value: short(review.r.tx.to) },
              { label: 'ETH sent', value: `${formatFixed(review.r.tx.value, 18, 6).text} ETH` },
              { label: 'Data fingerprint (calldata hash)', value: short(keccak256(review.r.tx.data)) },
              { label: 'Valid for', value: review.r.quote.expiresAt <= now ? 'EXPIRED — compare again' : `${Math.ceil((review.r.quote.expiresAt - now) / 1000)} s` },
            ]}
            footer="PUBLIC · EVERYONE CAN SEE THE AMOUNT, ADDRESSES AND TIME ON BOTH NETWORKS"
          >
            {review.r.needsApproval ? <Note tone="dotted" title="One extra step first">First you give the bridge permission to spend exactly this amount. Omega never asks for permission to spend all of it.</Note> : null}
            <T role="micro" muted>
              SAFETY CHECKS WE RAN OURSELVES
            </T>
            <Checks checks={review.r.checks} />
          </Receipt>
          <HandOff
            ready={review.r.ok && review.r.quote.expiresAt > now}
            why={review.r.ok ? 'PRICE EXPIRED · COMPARE AGAIN' : undefined}
            steps={reviewSteps}
            omegaFee={review.row.omegaFeeText}
            buildJob={() => buildReviewedJob({ kind: 'bridge', material: review.r.material, quote: review.r.quote, now: Date.now() })} />
        </Section>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ withdrawals

function Withdrawals({ initialHash = '' }: { initialHash?: string }) {
  const signer = useApp((st) => (st.mode === 'watch' && st.watch ? (st.watch.address as `0x${string}`) : null));
  const account = signer;
  const { c } = useTheme();
  const [hash, setHash] = useState(initialHash);
  const [busy, setBusy] = useState(false);
  const [obs, setObs] = useState<WithdrawalClaimObservation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const state = obs?.states[0];
  const reached = state ? withdrawalPhase(state) : -1;
  return (
    <>
      <Section label="TRACK A WITHDRAWAL" n="01" right={<FeatureTag id="public-bridge" />}>
        <T role="bodySm">Moving money from Robinhood Chain to Ethereum with the official bridge ({CANONICAL_BRIDGE_INFO.name})? Paste the transaction code here. We check both networks. After the safety waiting period, we prepare the step to collect your money and check it first.</T>
        <Field label="ROBINHOOD CHAIN TRANSACTION CODE (TX HASH)" placeholder="0x…" autoCapitalize="none" value={hash} onChangeText={(t) => { setHash(t.trim()); setObs(null); }} error={hash && !isTxHash(hash) ? 'This should be 0x followed by 64 letters and numbers.' : null} />
        <Btn
          kind="secondary"
          label={busy ? 'Checking both networks…' : 'Check status'}
          disabled={busy || !isTxHash(hash)}
          onPress={async () => {
            setBusy(true);
            setErr(null);
            try {
              setObs(await observeWithdrawalClaim(parentReadClient(), readClient(), 4663, hash as `0x${string}`));
            } catch (e) {
              recordError(e);
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        {busy ? <ActivityIndicator color={c.ink} /> : null}
        {err ? <Note tone="signal" title="Couldn't check">{`${err}. We show nothing rather than guess.`}</Note> : null}
      </Section>

      {obs && state ? (
        <Section label="STATUS" n="02">
          {PHASES.map((ph, i) => {
            const done = i <= reached || (i === 1 && reached >= 2);
            const current = !done && i === reached + 1 && reached >= 0;
            return (
              <View key={ph.state} style={{ flexDirection: 'row', alignItems: 'center', gap: space[3], paddingVertical: 6, borderBottomWidth: 1, borderColor: c.rule }}>
                {done ? <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: '#12754a', alignItems: 'center', justifyContent: 'center' }}><Icon name="check" size={12} color="#fff" strokeWidth={2.6} /></View> : current ? <View style={{ width: 20, height: 20, alignItems: 'center', justifyContent: 'center' }}><Pulse size={8} /></View> : <View style={{ width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, borderColor: c.dotted }} />}
                <T role="bodySm" style={{ flex: 1 }}>
                  {ph.label}
                </T>
              </View>
            );
          })}
          {obs.states.map((s, i) => {
            const d = describeWithdrawal(s);
            return (
              <View key={i} style={{ gap: 4 }}>
                <Stamp tone={d.tone === 'ink' ? 'inverse' : d.tone === 'signal' ? 'signal' : d.tone === 'pending' ? 'outline' : 'dotted'}>{d.label}</Stamp>
                <T role="bodySm">{d.detail}</T>
                {obs.viaOmega ? (
                  <>
                    <Row label="You sent" value={omegaWithdrawAmount(obs.viaOmega.grossAmount, obs.viaOmega.l1Token)} />
                    <Row label="Omega fee" value={omegaWithdrawAmount(obs.viaOmega.omegaFee, obs.viaOmega.l1Token)} />
                    <Row label="Crosses to Ethereum" value={omegaWithdrawAmount(obs.viaOmega.bridgedAmount, obs.viaOmega.l1Token)} />
                  </>
                ) : 'message' in s ? (
                  <Row label="Amount" value={`${formatFixed(s.message.callvalue, 18, 6).text} ETH`} accessory={<AssetIcon chainId={1} symbol="ETH" />} />
                ) : null}
                {'message' in s ? <Row label="To on Ethereum" value={short(s.message.destination)} /> : null}
                {s.kind === 'claimable' ? (
                  <>
                    <Receipt
                      title="Collect on Ethereum"
                      state="review"
                      rows={[
                        { label: 'Network', value: 'Ethereum · 1' },
                        { label: 'Contract', value: `Outbox ${OUTBOX ? short(OUTBOX) : ''}` },
                        { label: 'Function', value: 'executeTransaction' },
                        { label: 'Proof', value: `${s.proof.proof.length} parts · checked` },
                        { label: 'Data fingerprint (calldata hash)', value: short(keccak256(s.call.data)) },
                      ]}
                      footer="PUBLIC · ANYONE CAN SEE WHO GETS IT AND HOW MUCH"
                    />
                    <HandOff
                      ready
                      signLabel="Collect on Ethereum"
                      steps={account && account.toLowerCase() === s.message.destination.toLowerCase() ? [stepFrom('Collect on Ethereum', 'bridge_claim', account, { chainId: 1, to: s.call.to, data: s.call.data, value: 0n }, { chainId: 1, assetId: '1:native', amountRaw: s.message.callvalue.toString(), recipient: s.message.destination.toLowerCase() })] : undefined}
                      buildJob={() =>
                        buildReviewedJob({ kind: 'bridge_claim', now: Date.now(), simulatedBlock: s.confirmed.l1Block, material: { chainId: 1, from: s.message.destination.toLowerCase(), to: s.call.to.toLowerCase(), assetId: '1:native', amountRaw: s.message.callvalue.toString(), valueRaw: '0', calldataHash: keccak256(s.call.data), recipient: s.message.destination.toLowerCase() } })
                      }
                    />
                  </>
                ) : null}
              </View>
            );
          })}
          <T role="micro" muted>
            {`${withdrawalSummary(obs).toUpperCase()} · CHECKED ${new Date(obs.observedAt).toISOString().slice(11, 19)} UTC · ${obs.providers.l2} + ${obs.providers.l1}`}
          </T>
        </Section>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ deposits

function Deposits({ initialHash = '' }: { initialHash?: string }) {
  const signer = useApp((st) => (st.mode === 'watch' && st.watch ? (st.watch.address as `0x${string}`) : null));
  const account = signer;
  const { c } = useTheme();
  const [hash, setHash] = useState(initialHash);
  const [busy, setBusy] = useState(false);
  const [obs, setObs] = useState<DepositObservation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <Section label="TRACK A DEPOSIT" n="01" right={<FeatureTag id="public-bridge-deposits" />}>
        <T role="bodySm">Moved money from Ethereum to Robinhood Chain? Paste the Ethereum transaction code here. It usually arrives by itself in about 10 minutes. If a token transfer gets stuck, we prepare the step to finish it for your wallet.</T>
        <Field label="ETHEREUM TRANSACTION CODE (TX HASH)" placeholder="0x…" autoCapitalize="none" value={hash} onChangeText={(t) => { setHash(t.trim()); setObs(null); }} error={hash && !isTxHash(hash) ? 'This should be 0x followed by 64 letters and numbers.' : null} />
        <Btn
          kind="secondary"
          label={busy ? 'Checking both networks…' : 'Check status'}
          disabled={busy || !isTxHash(hash)}
          onPress={async () => {
            setBusy(true);
            setErr(null);
            try {
              setObs(await observeDeposit(parentReadClient(), readClient(), 4663, hash as `0x${string}`));
            } catch (e) {
              recordError(e);
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        {busy ? <ActivityIndicator color={c.ink} /> : null}
        {err ? <Note tone="signal" title="Couldn't check">{`${err}. We show nothing rather than guess.`}</Note> : null}
      </Section>
      {obs ? (
        <Section label="STATUS" n="02">
          <T role="bodySm">{depositSummary(obs)}</T>
          {obs.items.map((it, i) => {
            const d = describeDepositItem(it);
            return (
              <View key={i} style={{ borderRadius: 16, backgroundColor: c.paperSunk, padding: space[3], gap: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <T role="label">{it.kind === 'eth' ? 'ETH deposit' : 'Token deposit'}</T>
                  <Stamp tone={d.tone === 'ink' ? 'inverse' : d.tone === 'signal' ? 'signal' : d.tone === 'pending' ? 'outline' : 'dotted'}>{d.label}</Stamp>
                </View>
                <T role="bodySm">{d.detail}</T>
                {it.kind === 'eth' ? <Row label="Amount" value={`${formatFixed(it.value, 18, 6).text} ETH`} accessory={<AssetIcon chainId={4663} symbol="ETH" />} /> : <Row label="Deposit ID" sub="Technical: retryable ticket" value={short(it.ticketId)} />}
                {it.kind === 'retryable' && it.redeemCall ? (
                  <HandOff
                    ready
                    signLabel="Finish the deposit"
                    steps={account ? [stepFrom('Finish the deposit', 'bridge_redeem', account, { chainId: 4663, to: it.redeemCall.to, data: it.redeemCall.data, value: 0n }, { chainId: 4663, assetId: '4663:native', amountRaw: '0' })] : undefined}
                    buildJob={() => buildReviewedJob({ kind: 'bridge_redeem', now: Date.now(), simulatedBlock: it.l2Block ?? 0n, material: { chainId: 4663, from: it.params.to.toLowerCase(), to: it.redeemCall!.to.toLowerCase(), assetId: '4663:native', amountRaw: '0', valueRaw: '0', calldataHash: keccak256(it.redeemCall!.data) } })}
                  />
                ) : null}
              </View>
            );
          })}
          <T role="micro" muted>
            {`CHECKED ${new Date(obs.observedAt).toISOString().slice(11, 19)} UTC · ${obs.providers.l1} + ${obs.providers.l2}`}
          </T>
        </Section>
      ) : null}
    </>
  );
}

/** Sign steps for a checked partner deposit, exactly as the shared planner built them: an exact-amount approval first when needed, then the deposit. */
function partnerSteps(review: { row: RouteRow; r: PartnerReview }, account: `0x${string}`): SignStep[] {
  return review.r.steps.map((st) => {
    const m = st.material;
    const base = { chainId: m.chainId, assetId: m.assetId, amountRaw: m.amountRaw, ...(m.destinationChainId ? { destinationChainId: m.destinationChainId } : {}), ...(m.recipient ? { recipient: m.recipient } : {}), providerId: review.row.id };
    const title = st.id === 'approve' ? `Allow exactly this amount for ${review.row.name}` : `${review.row.name} transfer`;
    return stepFrom(title, st.kind, account, { chainId: st.tx.chainId, to: st.tx.to, data: st.tx.data, value: st.tx.value }, base);
  });
}

// ------------------------------------------------------------------------------------------------ official bridge

const ethText = (wei: bigint, dp = 6) => `${formatFixed(wei, 18, dp).text} ETH`;

/**
 * Review of an official-bridge transfer signed by this phone's wallet: the Omega fee first (read live), then what
 * arrives and when, then the one transaction (built by the shared builders). Once sent, a record follows it.
 */
function OfficialReview({ account, amount, dir }: { account: `0x${string}`; amount: bigint; dir: 'out' | 'in' }) {
  const { c } = useTheme();
  const [plan, setPlan] = useState<OfficialPlan | null>(null);
  const [fee, setFee] = useState<ResolvedOmegaFee | null | undefined>(undefined);
  const [kept, setKept] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const out = dir === 'out';
  const d = canonicalBridgeDeployment(4663)!;
  useEffect(() => {
    let alive = true;
    setPlan(null);
    (async () => {
      const rc = out ? readClient() : parentReadClient();
      const f = await resolveOmegaFee(rc, 'BRIDGE_OFFICIAL').catch(() => null);
      if (!alive) return;
      setFee(f);
      if (out) return setPlan(planOfficialWithdraw({ account, amount, fee: f, now: Date.now() }));
      const [hasCode, gas] = await Promise.all([parentAccountHasCode(parentReadClient(), account), depositNeedsGas(f) ? quoteEthRetryableGas(parentReadClient(), readClient(), d.l1.inbox) : Promise.resolve(null)]);
      if (alive) setPlan(planOfficialDeposit({ account, amount, fee: f, gas, hasCode, now: Date.now() }));
    })().catch((e: unknown) => {
      recordError(e);
      if (alive) setPlan({ ok: false, message: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e) });
    });
    return () => {
      alive = false;
    };
  }, [account, amount, out, n]); // eslint-disable-line react-hooks/exhaustive-deps

  const steps = useMemo(() => (plan?.ok ? [stepFrom(plan.title, 'bridge', account, plan.call, { chainId: plan.call.chainId, destinationChainId: plan.material.destinationChainId!, assetId: plan.material.assetId, amountRaw: plan.material.amountRaw, recipient: plan.material.recipient!, providerId: 'canonical' })] : []), [plan, account]);
  const feeText = plan?.ok ? (plan.fee.charged ? liveOmegaFeeText(fee, 'BRIDGE_OFFICIAL', amount, (x) => ethText(x, 8), out ? 4663 : 1) : plan.fee.text) : fee === null ? FEE_READ_FAILED : 'Reading the live Omega fee…';
  const from = out ? 'Robinhood Chain' : 'Ethereum';
  const to = out ? 'Ethereum' : 'Robinhood Chain';
  return (
    <Section label={`CHECK · OFFICIAL BRIDGE TO ${to.toUpperCase()}`} n="03">
      {!plan ? <ActivityIndicator color={c.ink} /> : null}
      {plan && !plan.ok ? (
        <>
          <Note tone="signal" title="Couldn't prepare this">{plan.message}</Note>
          <Btn kind="secondary" label="Check again" onPress={() => setN((x) => x + 1)} />
        </>
      ) : null}
      {plan && plan.ok ? (
        <>
          <Receipt
            title={`Official bridge · ${from} to ${to}`}
            state="review"
            rows={[
              { label: 'Omega fee', value: feeText, strong: true },
              { label: 'You send', value: ethText(amount, 8) },
              { label: `Arrives on ${to}`, value: ethText(plan.receive, 8), strong: true },
              ...(plan.bridgeGas > 0n ? [{ label: 'Bridge gas (unused part refunded on arrival)', value: `up to ${ethText(plan.bridgeGas, 8)}` }] : []),
              { label: 'When', value: out ? `After a safety waiting period of ${fmtSecs(challengeSeconds())}, then you collect it on Ethereum (an Ethereum network fee)` : 'Usually about 10 minutes' },
              { label: 'Goes to', value: `${short(account)} (the same address on ${to})` },
              { label: 'Network', value: `${from} · ${plan.call.chainId}` },
              { label: 'Contract', value: plan.viaOmega ? `Omega official-bridge contract ${short(plan.call.to)}` : out ? 'ArbSys (withdrawEth)' : `Inbox ${short(plan.call.to)} (depositEth)` },
              { label: 'ETH sent', value: ethText(plan.call.value, 8) },
              { label: 'Data fingerprint (calldata hash)', value: short(keccak256(plan.call.data)) },
            ]}
            footer="PUBLIC · EVERYONE CAN SEE THE AMOUNT, ADDRESSES AND TIME ON BOTH NETWORKS"
          >
            {out ? <Note tone="dotted" title="Two steps, a week apart">This sends now. When the waiting period is over, Home and this screen show “Ready to collect”, and you approve the collection on Ethereum from this phone. Anyone can collect it for you; the money always goes to your address.</Note> : null}
          </Receipt>
          <HandOff
            ready
            signLabel={out ? 'Move to Ethereum' : 'Move to Robinhood Chain'}
            steps={steps}
            omegaFee={feeText}
            summary={[{ label: 'Omega fee', value: feeText }, { label: `Arrives on ${to}`, value: ethText(plan.receive, 8) }]}
            onStep={(p) => {
              if ('hash' in p && p.hash) {
                void keepSentTransfer(plan, account, p.hash).then(() => setKept(p.hash!), recordError);
              }
            }}
          />
          {kept ? <Note tone="good" title="Following this transfer">It is listed at the top of Bridge. {out ? 'We check the waiting period and tell you when it is ready to collect.' : 'We check when it arrives.'}</Note> : null}
        </>
      ) : null}
    </Section>
  );
}

/** Official-bridge transfers sent from this phone: state, time left, and the claim on Ethereum when it is ready. */
function OfficialTransfers({ onTrack }: { onTrack: (dir: 'withdraw' | 'deposit', hash: string) => void }) {
  const records = useApp((s) => s.bridges);
  const [now, setNow] = useState(Date.now());
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!records.length) return null;
  const open = records.filter((r) => !['claimed', 'arrived', 'failed'].includes(r.state));
  const list = showAll ? records : open.length ? open : records.slice(0, 1);
  return (
    <Section label="YOUR OFFICIAL BRIDGE TRANSFERS" n="00" right={<FeatureTag id="public-bridge" />}>
      {list.map((r) => (
        <OfficialTransfer key={r.id} r={r} now={now} onTrack={onTrack} />
      ))}
      {records.length > list.length ? <Btn kind="quiet" size="sm" label={`Show all ${records.length}`} onPress={() => setShowAll(true)} /> : null}
    </Section>
  );
}

function OfficialTransfer({ r, now, onTrack }: { r: BridgeRecord; now: number; onTrack: (dir: 'withdraw' | 'deposit', hash: string) => void }) {
  const { c } = useTheme();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [claim, setClaim] = useState<{ call: { chainId: number; to: `0x${string}`; data: `0x${string}`; value: bigint }; value: bigint; dest: `0x${string}`; proofParts: number } | null>(null);
  const out = r.direction === 'withdraw';
  const gross = BigInt(r.amountWei);
  const claimSteps = useMemo(() => (claim ? [stepFrom('Collect on Ethereum', 'bridge_claim', r.account as `0x${string}`, { chainId: 1, to: claim.call.to, data: claim.call.data, value: 0n }, { chainId: 1, assetId: '1:native', amountRaw: claim.value.toString(), recipient: claim.dest.toLowerCase() })] : []), [claim, r.account]);
  const tone = r.state === 'ready' || r.state === 'needs_redeem' ? 'signal' : r.state === 'claimed' || r.state === 'arrived' ? 'inverse' : r.state === 'failed' || r.state === 'unknown' ? 'dotted' : 'outline';
  const check = async () => {
    setBusy(true);
    setErr(null);
    try {
      const { withdrawal } = await checkBridgeRecord(r);
      const st = withdrawal?.states[0];
      if (st?.kind === 'claimable') setClaim({ call: st.call, value: st.message.callvalue, dest: st.message.destination, proofParts: st.proof.proof.length });
      else setClaim(null);
    } catch (e) {
      recordError(e);
      setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));
    } finally {
      setBusy(false);
    }
  };
  const update = (fn: (x: BridgeRecord) => BridgeRecord) => {
    const cur = getState().bridges.find((x) => x.id === r.id) ?? r;
    const next = fn(cur);
    if (next !== cur) void saveBridgeRecord(next).catch(recordError);
  };
  return (
    <View style={{ borderRadius: 16, backgroundColor: c.paperSunk, padding: space[3], gap: 4 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space[2] }}>
        <T role="label">{out ? `To Ethereum · ${ethText(gross)}` : `From Ethereum · ${ethText(gross)}`}</T>
        <Stamp tone={tone}>{RECORD_WORD[r.state]}</Stamp>
      </View>
      {r.detail ? <T role="bodySm">{r.detail}</T> : null}
      {out && (r.state === 'pending' || r.state === 'challenge') ? <Row label="Ready to collect" value={timeLeftText(r, now)} mono={false} sub={r.readyAt ? `about ${new Date(r.readyAt).toISOString().slice(0, 16).replace('T', ' ')} UTC (estimate)` : undefined} /> : null}
      {r.feeWei ? <Row label="Omega fee" value={ethText(BigInt(r.feeWei), 8)} /> : null}
      {r.netWei ? <Row label={out ? 'Crosses to Ethereum' : 'Arrives on Robinhood Chain'} value={ethText(BigInt(r.netWei), 8)} /> : null}
      <Row label={out ? 'Robinhood Chain transaction' : 'Ethereum transaction'} value={short(r.sourceTxHash)} />
      {r.claimTxHash ? <Row label="Claim on Ethereum" value={short(r.claimTxHash)} /> : null}
      <Row label="Last checked" value={r.checkedAt ? `${new Date(r.checkedAt).toISOString().slice(11, 16)} UTC` : 'not yet'} mono={false} last />
      {r.state !== 'claimed' && r.state !== 'arrived' && r.state !== 'failed' ? <Btn kind={r.state === 'ready' ? 'primary' : 'secondary'} size="sm" label={busy ? 'Checking both networks…' : r.state === 'ready' ? 'Prepare the collection on Ethereum' : 'Check now'} disabled={busy} onPress={() => void check()} /> : null}
      {r.state === 'needs_redeem' ? <Btn kind="secondary" size="sm" label="Finish it in Track" onPress={() => onTrack('deposit', r.sourceTxHash)} /> : null}
      {busy ? <ActivityIndicator color={c.ink} /> : null}
      {err ? <Note tone="signal" title="Couldn't check">{`${err}. We show nothing rather than guess.`}</Note> : null}
      {claim && (r.state === 'ready' || r.state === 'claiming') ? (
        <>
          <Receipt
            title="Collect on Ethereum"
            state="review"
            rows={[
              { label: 'Omega fee', value: 'None (collecting has no Omega fee)' },
              { label: 'You collect', value: ethText(claim.value, 8), strong: true },
              { label: 'Goes to', value: short(claim.dest) },
              { label: 'Network', value: 'Ethereum · 1' },
              { label: 'Contract', value: `Outbox ${OUTBOX ? short(OUTBOX) : ''}` },
              { label: 'Function', value: 'executeTransaction' },
              { label: 'Proof', value: `${claim.proofParts} parts · checked against the Outbox` },
              { label: 'Data fingerprint (calldata hash)', value: short(keccak256(claim.call.data)) },
            ]}
            footer="PUBLIC · ANYONE CAN SEE WHO GETS IT AND HOW MUCH"
          />
          <HandOff
            ready
            signLabel="Collect on Ethereum"
            omegaFee="None (collecting has no Omega fee)"
            steps={claimSteps}
            onStep={(p) => {
              const t = Date.now();
              if (p.stage === 'sent') update((x) => markClaimSent(x, p.hash, t));
              else if (p.stage === 'confirmed') update((x) => markClaimConfirmed(markClaimSent(x, p.hash, t), t));
              else if (p.stage === 'failed' && p.job?.state === 'failed') update((x) => markClaimFailed(x, t));
            }}
          />
        </>
      ) : null}
    </View>
  );
}
