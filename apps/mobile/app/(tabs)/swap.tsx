import { useEffect, useState } from 'react';
import { buildExactInputSingleTx } from '@omega/chain';
import { SwapExecute, directPathTx, omegaRouterTx } from '../../src/ui/swapExec';
import { NeedWallet } from '../../src/ui/sign';
import { ActivityIndicator, Linking, Text, View } from 'react-native';
import { assetIdOf, createJob, parseUnits, transition, newIdempotencyKey, AmountError, type Job } from '@omega/domain';
import { formatFixed } from '@omega/design/geometry';
import { useApp, saveJob, recordError } from '../../src/state/store';
import { quoteEthToUsdg, readClient, useLoad, USDG } from '../../src/chain/reads';
import { altRequest, comparisonView, fetchAltQuotes } from '../../src/lib/swapCompare';
import { FeatureTag } from '../../src/ui/review';
import { DEMO_ADDR } from '../../src/lib/demoAddresses';
import { gType, radius, useTheme, space } from '../../src/theme';
import { AmountInput, Btn, Card, Choice, Icon, Note, Screen, Section, Stamp, T, Toggle, TokenIcon, TokenLogoTag } from '../../src/ui';
import { Receipt } from '../../src/ui/print';
import { RiskSummary, TokenPicker } from '../../src/ui/anyToken';
import { ANY_TEXT, needsCheck, omegaSwapLive, registryTokens, riskAllows, riskReport, singlePoolTwap, swapRoute, twapAllows, twapView, webSwapUrl, type PayToken, type PhoneToken } from '../../src/lib/anyToken';
import { readErc20Balance, universalAdapterFor } from '@omega/chain';

type Q = Awaited<ReturnType<typeof quoteEthToUsdg>>;
const PLACEHOLDER_RECIPIENT = DEMO_ADDR.placeholder;

export default function Swap() {
  const { g } = useTheme();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const wallet = useApp((s) => s.wallet);
  const canSign = !!watched && !!wallet && wallet.accounts.some((a) => a.address.toLowerCase() === watched.address.toLowerCase());
  const [amountText, setAmountText] = useState('0.01');
  const [slip, setSlip] = useState<'10' | '50' | '100'>('50');
  const [q, setQ] = useState<Q | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [saved, setSaved] = useState<string | null>(null);
  // What you get: USDG by default. Any token is checked and priced; with the Omega swap contract open the swap is
  // signed on this phone through it (the website stays as a second option).
  const [outToken, setOutToken] = useState<PhoneToken>(registryTokens()[0]!);
  const [acked, setAcked] = useState(false);
  // What you pay with: ETH, or any token you hold (picked from the list or pasted by address; checked like any token).
  const [payKind, setPayKind] = useState<'eth' | 'token'>('eth');
  const [payToken, setPayToken] = useState<PhoneToken>(registryTokens()[0]!);
  const [payAcked, setPayAcked] = useState(false);
  const pay: PayToken = payKind === 'eth' ? 'native' : payToken;
  const payDecimals = pay === 'native' ? 18 : pay.decimals;
  const paySymbol = pay === 'native' ? 'ETH' : pay.symbol;
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  let amountIn: bigint | null = null;
  let amountErr: string | null = null;
  try {
    amountIn = parseUnits(amountText, payDecimals, { locale: 'en' });
    if (amountIn === 0n) amountErr = 'Enter an amount above zero.';
  } catch (e) {
    amountErr = e instanceof AmountError ? e.message : 'Invalid amount.';
  }
  const quote = q?.result.quote;
  const left = quote ? Math.max(0, Math.ceil((quote.expiresAt - now) / 1000)) : 0;
  const expired = !!quote && left === 0;
  const recipient = (mode === 'watch' && watched ? watched.address : PLACEHOLDER_RECIPIENT) as `0x${string}`;
  // Any token in or out, or the Omega swap contract live: priced by route; signed here through Omega when it can run.
  const anyMode = needsCheck(outToken) || pay !== 'native' || omegaSwapLive();
  const samePair = pay === 'native' ? outToken.checked && outToken.symbol === 'WETH' : pay.address === outToken.address;
  const isWeth = samePair;
  const outNeedsCheck = needsCheck(outToken);
  const payNeedsCheck = pay !== 'native' && needsCheck(pay);
  const [risk, recheck] = useLoad(outNeedsCheck ? `risk-${outToken.address}` : null, () => riskReport(readClient(), outToken.address));
  const [payRisk, payRecheck] = useLoad(payNeedsCheck ? `risk-${(pay as PhoneToken).address}` : null, () => riskReport(readClient(), (pay as PhoneToken).address));
  const [payBal] = useLoad(pay !== 'native' && mode === 'watch' && watched ? `bal-${pay.address}-${watched.address}` : null, () => readErc20Balance(readClient(), (pay as PhoneToken).address, watched!.address as `0x${string}`));
  const [route] = useLoad(anyMode && !samePair && amountIn && !amountErr ? `route-${pay === 'native' ? 'eth' : pay.address}-${outToken.address}-${amountIn}-${slip}` : null, () => swapRoute(readClient(), pay, outToken, amountIn!, Number(slip)));
  const gateOut = outNeedsCheck ? riskAllows(risk.status === 'ok' ? risk.data : undefined, acked) : { allowed: true, reason: null };
  const gatePay = payNeedsCheck ? riskAllows(payRisk.status === 'ok' ? payRisk.data : undefined, payAcked) : { allowed: true, reason: null };
  const gate = !gatePay.allowed ? gatePay : gateOut;
  // Average-price check (red team round 4): the pool price versus its 30-minute average, read with every price.
  const [twapAck, setTwapAck] = useState(false);
  const [singleTwap] = useLoad(quote && q && !anyMode ? `twap-${quote.quoteId}` : null, () => singlePoolTwap(readClient(), { pool: q!.result.best.pool, fee: q!.result.best.fee, blockNumber: q!.result.blockNumber }, 'native', USDG));
  const twap = anyMode ? (route.status === 'ok' ? route.data.twap : undefined) : singleTwap.status === 'ok' ? singleTwap.data : undefined;
  const tv = twapView(twap);
  const tGate = twapAllows(twap, twapAck);
  useEffect(() => setTwapAck(false), [quote?.quoteId, route.status === 'ok' ? route.data.blockNumber : null, outToken.address, payKind]);
  const twapBlock = tv.note ? (
    <View testID="m-twap-note">
      <Note tone={tv.note.tone} title={tv.note.title}>
        {tv.note.body}
      </Note>
      {tv.needsConfirm ? <Toggle label="Continue anyway" hint="I understand the price just moved against me." value={twapAck} onChange={setTwapAck} /> : null}
    </View>
  ) : null;
  const outPreview = anyMode ? (route.status === 'ok' ? formatFixed(route.data.expectedOut, outToken.decimals, 4).text : null) : quote && q ? formatFixed(BigInt(quote.expectedAmountOut), q.outDecimals, 4).text : null;

  return (
    <Screen title="Swap" kicker="ANY TOKEN ON ROBINHOOD CHAIN" back={false} right={<FeatureTag id="mobile-wallet-swap" />}>
      <Card hero style={{ gap: space[3] }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text style={[gType('label'), { color: g.text2, fontSize: 13 }]}>You pay</Text>
          <Choice label="Pay with" value={payKind} options={[{ key: 'eth', label: 'ETH' }, { key: 'token', label: 'A token' }]} onChange={(k) => { setPayKind(k); setPayAcked(false); setQ(null); }} />
        </View>
        <AmountInput
          value={amountText}
          onChange={(t) => { setAmountText(t); setQ(null); }}
          symbol={paySymbol}
          token={pay === 'native' ? { address: 'native', name: 'Ether' } : { address: pay.address, name: pay.name }}
          error={amountErr}
          sub={payBal.status === 'ok' ? `You hold ${formatFixed(payBal.data.raw ?? 0n, payDecimals, 6).text} ${paySymbol}` : mode === 'watch' ? undefined : 'No wallet connected · prices still work'}
        />
        <View style={{ alignItems: 'center', marginVertical: -space[2], zIndex: 2 }}>
          <View style={{ width: 40, height: 40, borderRadius: 14, backgroundColor: g.accent, alignItems: 'center', justifyContent: 'center', boxShadow: `0 0 0 4px ${g.glassStrong}` } as object}>
            <Icon name="arrowDown" size={20} color={g.onAccent} strokeWidth={2} />
          </View>
        </View>
        <View style={{ backgroundColor: g.fill, borderRadius: radius.lg, padding: space[3], gap: 6 }}>
          <Text style={[gType('label'), { color: g.text2, fontSize: 13 }]}>You get</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[2] }}>
            <Text style={[gType('hero'), { flex: 1, fontSize: 30, lineHeight: 36, color: outPreview ? g.text : g.text3 }]} numberOfLines={1} adjustsFontSizeToFit>
              {outPreview ?? '—'}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: g.glassStrong, borderRadius: 999, paddingLeft: 6, paddingRight: 12, paddingVertical: 6 }}>
              <TokenIcon symbol={outToken.symbol} name={outToken.name} address={outToken.address} size={24} />
              <Text style={[gType('headline'), { color: g.text, fontSize: 15 }]}>{outToken.symbol}</Text>
            </View>
          </View>
          <Text selectable style={[gType('data'), { color: g.text3, fontSize: 11 }]}>{outToken.address} · {outToken.checked ? 'on our checked list' : 'not on our checked list'}</Text>
          <TokenLogoTag symbol={outToken.symbol} name={outToken.name} address={outToken.address} />
        </View>
        <Text style={[gType('label'), { color: g.text2 }]}>Price may move by at most</Text>
        <Choice label="Slippage" value={slip} options={[{ key: '10', label: '0.1 %' }, { key: '50', label: '0.5 %' }, { key: '100', label: '1 %' }]} onChange={(k) => { setSlip(k); setQ(null); }} />
      </Card>
      {payKind === 'token' ? <TokenPicker label="Pay with" value={payToken} onSelect={(t) => { setPayToken(t); setPayAcked(false); setQ(null); }} /> : null}
      {payNeedsCheck ? <RiskSummary token={payToken} {...(payRisk.status === 'ok' ? { report: payRisk.data } : {})} {...(payRisk.status === 'error' ? { error: payRisk.error } : {})} acked={payAcked} onAck={setPayAcked} onRetry={payRecheck} /> : null}
      <TokenPicker label="You get" value={outToken} onSelect={(t) => { setOutToken(t); setAcked(false); setQ(null); }} />
      {outNeedsCheck ? <RiskSummary token={outToken} {...(risk.status === 'ok' ? { report: risk.data } : {})} {...(risk.status === 'error' ? { error: risk.error } : {})} acked={acked} onAck={setAcked} onRetry={recheck} /> : null}
      {isWeth ? <Note tone="dotted" title="Same thing">{pay === 'native' ? 'ETH and WETH count as the same thing here. Pick another token.' : 'You pay and get the same token. Pick another one.'}</Note> : null}
      {anyMode ? (
        <>
          {route.status === 'loading' ? <ActivityIndicator color={g.text2} /> : null}
          {route.status === 'error' ? <Note tone="signal" title="No price">{`${route.error}. We show nothing rather than an old or guessed price.`}</Note> : null}
          {route.status === 'ok' ? (
            <Receipt
              title="Swap price"
              state="review"
              rows={[
                { label: 'You pay', value: `${amountText} ${paySymbol}`, strong: true },
                { label: 'You get (about)', value: `${formatFixed(route.data.expectedOut, outToken.decimals, 4).text} ${outToken.symbol}` },
                { label: 'You get at least', value: `${formatFixed(route.data.minAmountOut, outToken.decimals, 4).text} ${outToken.symbol}`, strong: true },
                { label: 'Price change from your trade', value: route.data.priceImpactBps === null ? 'Could not be measured' : `${(route.data.priceImpactBps / 100).toFixed(2)} %` },
                { label: 'Route', value: route.data.legLabels.join(' → ') },
                { label: 'Omega fee', value: route.data.feeText },
                ...(tv.row ? [tv.row] : []),
                ...(pay !== 'native' ? [{ label: 'Spending permission', value: `Exactly ${amountText} ${paySymbol}, never more` }] : []),
                { label: 'Price from', value: `block ${route.data.blockNumber.toString()}` },
              ]}
              footer="PUBLIC · EVERYONE CAN SEE THIS SWAP"
            >
              <T role="bodySm" muted>
                {route.data.mode === 'omega' ? ANY_TEXT.viaOmega : route.data.mode === 'direct' ? ANY_TEXT.noOmegaFee : `${route.data.priceOnlyReason ?? ANY_TEXT.quoteOnly} You can see the price, but you can't swap on this route yet.`}
              </T>
            </Receipt>
          ) : null}
          {route.status === 'ok' ? twapBlock : null}
          {!gate.allowed && (risk.status === 'ok' || payRisk.status === 'ok') ? <Note tone="dotted" title="Can't continue yet">{gate.reason ?? ''}</Note> : null}
          {canSign && route.status === 'ok' && route.data.mode === 'omega' && universalAdapterFor(4663) ? (
            <View testID="m-swap-omega">
              <SwapExecute
                disabled={!gate.allowed || !tGate.allowed || isWeth || !amountIn || !!amountErr}
                plan={{
                  from: watched!.address as `0x${string}`,
                  payToken: pay === 'native' ? null : { address: pay.address, symbol: pay.symbol, decimals: pay.decimals },
                  amountIn: amountIn ?? 0n,
                  outSymbol: outToken.symbol,
                  omegaFee: route.data.feeText,
                  spender: { address: universalAdapterFor(4663)!.toLowerCase() as `0x${string}`, name: 'The Omega swap contract' },
                  summary: [
                    { label: 'You pay', value: `${amountText} ${paySymbol}`, strong: true },
                    { label: 'You get at least', value: `${formatFixed(route.data.minAmountOut, outToken.decimals, 4).text} ${outToken.symbol}`, strong: true },
                    { label: 'Route', value: `Omega swap contract · ${route.data.legLabels.join(' → ')}` },
                    ...(tv.row ? [tv.row] : []),
                  ],
                  swapTx: () => omegaRouterTx({ adapter: universalAdapterFor(4663)!.toLowerCase() as `0x${string}`, account: watched!.address as `0x${string}`, route: route.data, tokenIn: pay === 'native' ? 'native' : pay.address, tokenOut: outToken.address, amountIn: amountIn! }),
                }}
              />
            </View>
          ) : canSign && route.status === 'ok' && route.data.mode === 'direct' && route.data.directV3Path ? (
            <SwapExecute
              disabled={!gate.allowed || !tGate.allowed || isWeth || !amountIn || !!amountErr}
              plan={{
                from: watched!.address as `0x${string}`,
                payToken: pay === 'native' ? null : { address: pay.address, symbol: pay.symbol, decimals: pay.decimals },
                amountIn: amountIn ?? 0n,
                outSymbol: outToken.symbol,
                omegaFee: route.data.feeText,
                summary: [
                  { label: 'You pay', value: `${amountText} ${paySymbol}`, strong: true },
                  { label: 'You get at least', value: `${formatFixed(route.data.minAmountOut, outToken.decimals, 4).text} ${outToken.symbol}`, strong: true },
                  { label: 'Route', value: route.data.legLabels.join(' → ') },
                  ...(tv.row ? [tv.row] : []),
                ],
                swapTx: () => directPathTx({ path: route.data.directV3Path!, recipient: watched!.address as `0x${string}`, amountIn: amountIn!, minAmountOut: route.data.minAmountOut, payWithEth: pay === 'native' }),
              }}
            />
          ) : (
          <Btn
            kind={canSign ? 'secondary' : 'primary'}
            label="Continue on the Omega website"
            hint={`Opens the website with these tokens and amount. You check everything and sign there in your own wallet${pay !== 'native' ? ' (first a permission for exactly this amount, then the swap)' : ''}.`}
            disabled={!gate.allowed || !tGate.allowed || isWeth || !amountIn || !!amountErr || route.status !== 'ok' || !route.data.direct}
            onPress={() => void Linking.openURL(webSwapUrl({ tokenIn: pay === 'native' ? 'native' : pay.address, tokenOut: outToken.address, amount: amountText }))}
          />
          )}
        </>
      ) : null}
      {!anyMode && !isWeth ? (
      <Btn
        label={busy ? 'Getting price…' : quote ? 'Get a new price' : 'Get price'}
        hint="Asks Uniswap for today's price. No wallet needed, nothing is sent."
        disabled={busy || !amountIn || !!amountErr}
        onPress={async () => {
          setBusy(true);
          setErr(null);
          setSaved(null);
          try {
            setQ(await quoteEthToUsdg(amountIn!, recipient, Number(slip)));
          } catch (e) {
            recordError(e);
            setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));
          } finally {
            setBusy(false);
          }
        }}
      />
      ) : null}
      {busy ? <ActivityIndicator color={g.text2} /> : null}
      {err ? <Note tone="signal" title="No price">{`${err}. We show nothing rather than an old or guessed price.`}</Note> : null}

      {quote && q && !anyMode && !isWeth ? (
        <>
          <Receipt
            title="Swap price"
            state={expired ? 'unknown' : 'review'}
            rows={[
              { label: 'You pay', value: `${formatFixed(BigInt(quote.amountIn), 18, 6).text} ETH`, strong: true },
              { label: 'You get (about)', value: `${formatFixed(BigInt(quote.expectedAmountOut), q.outDecimals, 4).text} ${q.outSymbol}` },
              { label: 'You get at least', value: `${formatFixed(BigInt(quote.minimumReceived), q.outDecimals, 4).text} ${q.outSymbol}`, strong: true },
              { label: 'Slippage', value: `${(quote.slippageBps / 100).toFixed(2)} %` },
              { label: 'Price change from your trade', value: `${(quote.priceImpactBps / 100).toFixed(2)} %` },
              ...quote.fees.map((f) => ({ label: f.label, value: `${formatFixed(BigInt(f.amount), f.token.decimals, 6).text} ${f.token.symbol}${f.precision !== 'exact' ? ` (${f.precision})` : ''}` })),
              { label: 'Route', value: `Uniswap v3 · ${q.result.best.fee / 10_000}% pool fee · public` },
              ...(tv.row ? [tv.row] : [{ label: 'Average price (30 min)', value: singleTwap.status === 'error' ? 'Couldn’t check' : 'Checking…' }]),
              { label: 'Router', value: `${quote.target.slice(0, 8)}…${quote.target.slice(-6)}` },
              { label: 'Price from', value: `block ${q.result.blockNumber.toString()} · ${q.result.provider}` },
              { label: 'Valid for', value: expired ? 'EXPIRED — get a new price' : `${left} s` },
              { label: 'Goes to', value: mode === 'watch' && watched ? `${watched.address.slice(0, 6)}…${watched.address.slice(-4)} (the address you\'re viewing)` : 'No wallet connected' },
            ]}
            footer="PUBLIC · EVERYONE CAN SEE THIS SWAP"
          >
            {quote.limitations.map((l) => (
              <T key={l} role="bodySm" muted>
                · {l}
              </T>
            ))}
          </Receipt>
          {expired ? <Stamp tone="dotted">PRICE IS OLD · GET A NEW ONE FIRST</Stamp> : null}
          {twapBlock}
          <Compare quoteId={quote.quoteId} amountIn={BigInt(quote.amountIn)} v3Out={BigInt(quote.expectedAmountOut)} v3Route={`v3 fee ${q.result.best.fee / 10_000}%`} out={{ decimals: q.outDecimals, symbol: q.outSymbol }} />
          {mode === 'watch' && watched && !expired ? (
            <Btn
              kind="secondary"
              label={saved ? 'Saved to Activity' : 'Save to Activity'}
              hint="Keeps this swap (not sent) on this phone. No private info is saved."
              disabled={!!saved}
              onPress={async () => {
                const t = Date.now();
                let job: Job = createJob({ id: `swap-${t.toString(36)}`, idempotencyKey: newIdempotencyKey(), kind: 'swap', material: { chainId: 4663, from: watched.address, to: quote.target, assetId: assetIdOf(4663, 'native'), amountRaw: quote.amountIn.toString(), slippageBps: quote.slippageBps, providerId: quote.providerId }, now: t });
                for (const ev of [{ type: 'START_VALIDATION' } as const, { type: 'QUOTE_RECEIVED', quoteId: quote.quoteId, expiresAt: quote.expiresAt, providerId: quote.providerId } as const, { type: 'OPEN_REVIEW' } as const]) {
                  const r = transition(job, ev, Date.now());
                  if (!r.ok) return setErr(r.message);
                  job = r.job;
                }
                try {
                  await saveJob(job);
                  setSaved(job.id);
                } catch (e) {
                  setErr(String(e));
                }
              }}
            />
          ) : null}
          {canSign ? (
            <SwapExecute
              disabled={expired || !tGate.allowed}
              plan={{
                from: watched!.address as `0x${string}`,
                payToken: null,
                amountIn: BigInt(quote.amountIn),
                outSymbol: q.outSymbol,
                omegaFee: 'None today (Uniswap v3, signed by you)',
                summary: [
                  { label: 'You pay', value: `${formatFixed(BigInt(quote.amountIn), 18, 6).text} ETH`, strong: true },
                  { label: 'You get at least', value: `${formatFixed(BigInt(quote.minimumReceived), q.outDecimals, 4).text} ${q.outSymbol}`, strong: true },
                  { label: 'Pool', value: `Uniswap v3 · ${q.result.best.fee / 10_000}%` },
                  ...(tv.row ? [tv.row] : []),
                ],
                swapTx: () => buildExactInputSingleTx(4663, quote, q.result.best.fee),
              }}
            />
          ) : (
            <NeedWallet action="swap" />
          )}
        </>
      ) : null}
    </Screen>
  );
}

/** Price comparison (quotes only). Only the Uniswap v3 route above is ever prepared for signing. */
function Compare({ quoteId, amountIn, v3Out, v3Route, out }: { quoteId: string; amountIn: bigint; v3Out: bigint; v3Route: string; out: { decimals: number; symbol: string } }) {
  const { g } = useTheme();
  const [alts, reload] = useLoad(`compare-${quoteId}`, () => fetchAltQuotes(readClient(), altRequest({ address: 'native', decimals: 18 }, { address: USDG, decimals: out.decimals }, amountIn)));
  const view = alts.status === 'ok' ? comparisonView(v3Out, v3Route, alts.data, out) : null;
  return (
    <Section label="Compare prices">
      <T role="bodySm" muted>
        Prices from Uniswap v4, KyberSwap and ParaSwap, for comparison. We can't fully check their transactions, so you can't swap through them here. Answers from unknown contracts are refused.
      </T>
      {alts.status === 'loading' || alts.status === 'idle' ? (
        <T role="bodySm" muted>
          Comparing prices…
        </T>
      ) : alts.status === 'error' ? (
        <>
          <Note tone="dotted" title="Couldn't compare prices">{alts.error}</Note>
          <Btn kind="secondary" label="Retry" onPress={reload} />
        </>
      ) : view ? (
        <View>
          {view.rows.map((r) => (
            <View key={r.provider} accessibilityLabel={`${r.label}: ${r.amountText}, ${r.diffText}, ${r.execText}`} style={{ paddingVertical: 8, borderBottomWidth: 1, borderColor: g.hair, gap: 2 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space[2] }}>
                <T role="label" style={{ flexShrink: 1 }}>
                  {r.label}
                </T>
                <Stamp tone={r.executable ? 'inverse' : r.status === 'ok' ? 'outline' : 'dotted'}>{r.best ? `${r.execText} · BEST PRICE` : r.execText}</Stamp>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <T role="data">{r.amountText}</T>
                <T role="data" muted>
                  {r.diffText}
                </T>
              </View>
              {r.status !== 'ok' ? (
                <T role="micro" muted keepCase>
                  {r.note}
                </T>
              ) : null}
            </View>
          ))}
          <T role="bodySm" style={{ marginTop: space[2] }}>
            {view.summary}
          </T>
        </View>
      ) : null}
    </Section>
  );
}
