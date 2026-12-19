import { useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { erc20Abi, keccak256 } from 'viem';
import { bridgeTokenPair, resolveOmegaFee, CANONICAL_BRIDGE_INFO, canonicalBridgeDeployment, observeDeposit, observeWithdrawalClaim, PARTNER_BRIDGES, type DepositObservation, type WithdrawalClaimObservation } from '@omega/chain';
import { parseUnits, AmountError } from '@omega/domain';
import { formatFixed } from '@omega/design/geometry';
import { useApp, recordError } from '../src/state/store';
import { parentReadClient, readClient, readClientFor } from '../src/chain/reads';
import { DEMO_ADDR } from '../src/lib/demoAddresses';
import { assetDecimals, assetsFor, bestRoute, compareRoutes, depositSummary, describeDepositItem, describeWithdrawal, destinationsFrom, isTxHash, partnerSpender, reviewPartnerDeposit, routesForAccount, withdrawalPhase, withdrawalSummary, type BridgeAsset, type PartnerReview, type RouteRow } from '../src/lib/bridgeRoutes';
import { buildReviewedJob } from '../src/lib/reviewJob';
import { useTheme, space } from '../src/theme';
import { Btn, Choice, Field, Hatch, Icon, Note, Pulse, Row, Screen, Section, Stamp, T, TokenIcon } from '../src/ui';
import { verifiedBySymbol } from '../src/lib/tokenLogo';
import { Receipt } from '../src/ui/print';
import { Checks, FeatureTag, HandOff, stepFrom, type SignStep } from '../src/ui/review';
import { STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';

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
  return (
    <Screen title="Bridge" kicker="MOVE MONEY BETWEEN NETWORKS" right={<FeatureTag id="partner-bridges" />}>
      <Choice label="Bridge section" value={tab} options={[{ key: 'routes', label: 'Move money' }, { key: 'withdraw', label: 'Track: to Ethereum' }, { key: 'deposit', label: 'Track: from Ethereum' }]} onChange={setTab} />
      {tab === 'routes' ? <Routes /> : tab === 'withdraw' ? <Withdrawals /> : <Deposits />}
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
                    // Sending with the official bridge isn't in the phone app: the store build shows the comparison
                    // only (no greyed-out button). Tracking one already sent works in the Track tabs.
                    STORE_BUILD_HIDES_UNFINISHED ? (
                      <T role="bodySm" muted>Shown to compare. To send with the official bridge, use app.omegavault.tech; you can track it here in the Track tabs.</T>
                    ) : (
                      <Btn kind="secondary" label="Use the official bridge" disabled hint="Sending with the official bridge isn't in the phone app yet. Use it on app.omegavault.tech, or pick a fast option above. You can track one you already sent in the Track tabs." />
                    )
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
            steps={account ? partnerSteps(review, account) : undefined}
            omegaFee={review.row.omegaFeeText}
            buildJob={() => buildReviewedJob({ kind: 'bridge', material: review.r.material, quote: review.r.quote, now: Date.now() })} />
        </Section>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ withdrawals

function Withdrawals() {
  const signer = useApp((st) => (st.mode === 'watch' && st.watch ? (st.watch.address as `0x${string}`) : null));
  const account = signer;
  const { c } = useTheme();
  const [hash, setHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [obs, setObs] = useState<WithdrawalClaimObservation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const state = obs?.states[0];
  const reached = state ? withdrawalPhase(state) : -1;
  return (
    <>
      <Section label="TRACK A WITHDRAWAL" n="01" right={STORE_BUILD_HIDES_UNFINISHED ? undefined : <FeatureTag id="public-bridge" />}>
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

function Deposits() {
  const signer = useApp((st) => (st.mode === 'watch' && st.watch ? (st.watch.address as `0x${string}`) : null));
  const account = signer;
  const { c } = useTheme();
  const [hash, setHash] = useState('');
  const [busy, setBusy] = useState(false);
  const [obs, setObs] = useState<DepositObservation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <Section label="TRACK A DEPOSIT" n="01" right={STORE_BUILD_HIDES_UNFINISHED ? undefined : <FeatureTag id="public-bridge-deposits" />}>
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
