import { OmegaMark } from '@omega/design/glass';
import { useFeeCap } from '../lib/fee.ts';
import { useEffect, useMemo, useState } from 'react';
import { Address, AmountInput, Button, Field, QR, Receipt, Row, RuledList, Stamp, TxReview, type MaterialChange } from '@omega/design';
import { checkOmegaAccountChain, omegaAccountFactories, OMEGA_DEPLOYMENTS, buildExactApprovalTx, readErc20Allowance, canDeliverEth, universalAdapterFor, twapWarningText, type TwapCheck, ARBSYS_ADDRESS, ARBSYS_ABI, buildCanonicalWithdrawEthViaOmega, buildDepositEth, buildL1DepositEthViaOmega, buildPublicSendViaOmega, feeDeadline, omegaFeeLine, quoteEthRetryableGas, resolveOmegaFee, canonicalBridgeDeployment, confirmPeriodSeconds, explorerAddressUrl, explorerTxUrl, getReadableChain, observeDeposit, observeWithdrawalClaim, parentAccountHasCode, type BuiltCall, type CanonicalBridgeDeployment, type DepositObservation, type FeeTier, type WithdrawalClaimObservation } from '@omega/chain';
import { assetId, materialDigest, type Asset, type Job } from '@omega/domain';
import { encodeFunctionData, getAddress, isAddress, keccak256, type Hex } from 'viem';
import { useApp, useLive, useNow, shortErr } from '../lib/state.tsx';
import { rc } from '../lib/chain.ts';
import { liveQuote, omegaOnlySwaps, preSignCheck, readBalances, swapSupported, swapTx, tokensFor, type TokenDef } from '../lib/chain.ts';
import { BASE_CHAIN_ID, isNextChain, remoteJobChains, remoteName, remoteReason } from '../../shared/baseNetwork.ts';
import { FLAVOUR } from '../lib/networks.ts';
import { ClientError, newId, send } from '../lib/client.ts';
import { DEMO } from '../lib/demo.ts';
import { DemoBand, ExtLink, Maturity, Note, ScreenHeader, Section, Source, fmt, stateWord, useNav } from '../parts.tsx';
import { Done, Icon, Sheet } from '../kit.tsx';
import { UnlockWallet } from './Wallet.tsx';
import { BridgeRoutes } from './BridgeRoutes.tsx';
import { HANDOFF_OFF_TEXT, REVIEW_NEXT_TEXT, SIGNING_TEXT } from '../lib/compat.ts';
import { AnyTokenField, RiskBox } from '../AnyToken.tsx';
import { TokenChip, TokenMark, TokenPair, TokenTag } from '../tokens.tsx';
import { jobTokens } from '../lib/tokenCall.ts';
import { twapAllows, twapDisplay } from '../lib/twap.ts';
import { ANY_TEXT, anyRoute, mergeTokens, needsCheck, pastedToken, omegaOpensText, omegaSwapStatus, registryTokens, riskAllows, riskReport, webSwapUrl, type AnyTokenDef } from '../lib/anyToken.ts';
import { prepareOmegaSwap } from '../lib/omegaSwap.ts';

const WEB_APP: string | undefined = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__.webAppUrl : undefined;

const SIGNING = SIGNING_TEXT;

const KIND_WORD: Record<string, string> = { swap: 'Swap', transfer: 'Send', approve: 'Spending permission', revoke: 'Remove permission', bridge: 'Bridge', bridge_claim: 'Bridge claim', bridge_redeem: 'Bridge delivery', hoodlock_lock: 'Lock', hoodlock_extend: 'Extend lock', hoodlock_withdraw: 'Withdraw lock', vault_deposit: 'Vault deposit', vault_withdraw: 'Vault withdrawal', vault_action: 'Vault', agent_wallet: 'Agent wallet' };
const kindWord = (k: string) => KIND_WORD[k] ?? k.replace(/_/g, ' ');
const CLAIM_WORD: Record<string, string> = { claimed: 'claimed', claimable: 'ready to claim', waiting: 'waiting period', pending: 'waiting', not_found: 'not found', no_withdrawal: 'nothing to claim', reverted: 'failed' };

/** Amount of a withdrawal sent through Omega's official-bridge contract: ETH, or token base units (decimals unknown here). */
function omegaWithdrawAmount(v: bigint, l1Token: string): string {
  return /^0x0{40}$/i.test(l1Token) ? `${fmt(v, 18, 8)} ETH` : `${v.toString()} token units (${l1Token.slice(0, 6)}…${l1Token.slice(-4)})`;
}

function needWatch() {
  return (
    <Note tone="dotted">
      Create or import an Omega wallet (or add an address to watch) first. Then you prepare, check and sign everything here.
    </Note>
  );
}

// ---------------------------------------------------------------------------------------------------- Swap
export function Swap({ outAddress }: { outAddress?: string } = {}) {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  // Registry tokens first; tokens picked by address or from discovery are added (each one is checked before hand-off).
  const [extra, setExtra] = useState<AnyTokenDef[]>([]);
  const tokens = useMemo(() => mergeTokens(registryTokens(chainId), extra), [chainId, extra]);
  const addToken = (t: AnyTokenDef) => setExtra((p) => (p.some((x) => x.id === t.id) ? p : [...p, t]));
  const [acked, setAcked] = useState<ReadonlySet<string>>(new Set());
  const [twapAck, setTwapAck] = useState(false);
  const [inId, setInId] = useState(tokens[0]?.id ?? '');
  const [outId, setOutId] = useState(tokens[1]?.id ?? '');
  const [text, setText] = useState('0.01');
  const [slip, setSlip] = useState(50);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Opened for a given token (e.g. "Buy $OMEGA"): look it up by address (checked like any pasted token), ETH in.
  useEffect(() => {
    if (!outAddress) return;
    let live = true;
    void pastedToken(chainId, outAddress).then((t) => {
      if (!live) return;
      addToken(t);
      setOutId(t.id);
      const eth = tokens.find((x) => x.address === 'native');
      if (eth) setInId(eth.id);
    }).catch((e) => live && setErr(`Couldn't load that token: ${shortErr(e)}`));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outAddress, chainId]);
  const tIn = tokens.find((t) => t.id === inId);
  const tOut = tokens.find((t) => t.id === outId);
  const [debounced, setDebounced] = useState(text);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(text), 450);
    return () => window.clearTimeout(t);
  }, [text]);
  const amountRaw = useMemo(() => {
    if (!tIn) return null;
    try {
      const [i = '0', f = ''] = debounced.trim().split('.');
      if (!/^\d+$/.test(i) || !/^\d*$/.test(f) || f.length > tIn.decimals) return null;
      const v = BigInt(i) * 10n ** BigInt(tIn.decimals) + BigInt((f || '0').padEnd(tIn.decimals, '0').slice(0, tIn.decimals));
      return v > 0n ? v : null;
    } catch {
      return null;
    }
  }, [debounced, tIn]);
  // Quotes are read-only; without a watched address the router calldata is never offered for review.
  const recipient = (watch ?? DEMO.address) as `0x${string}`;
  // Once the Omega swap contract is open (deployed AND its venues switched on after their public wait) every pair goes
  // through it (signed on the website), registry pairs too. Until then registry pairs swap here, straight on Uniswap.
  const [swapStatus] = useLive(universalAdapterFor(chainId) ? `swapstatus:${chainId}` : null, () => omegaSwapStatus(chainId));
  const omegaOpen = swapStatus.status === 'ok' && swapStatus.data.open;
  const opensAt = swapStatus.status === 'ok' ? swapStatus.data.opensAt : null;
  // Base: always the Omega route (no plain Uniswap path, no website hand-off), like the web app.
  const anyMode = !!tIn && !!tOut && (omegaOnlySwaps(chainId) || needsCheck(tIn) || needsCheck(tOut) || omegaOpen);
  // Plain ETH out only through the Omega swap router (swapToEth); straight on Uniswap the extension asks for WETH.
  const ethOutOk = omegaOpen && canDeliverEth(chainId);
  const pairOk = !!tIn && !!tOut && !!amountRaw && swapSupported(chainId) && tIn.id !== tOut.id && (tOut.address !== 'native' || (ethOutOk && tIn.address !== 'native'));
  const key = pairOk && !anyMode ? `q:${chainId}:${tIn.id}:${tOut.id}:${amountRaw}:${slip}:${recipient}` : null;
  const [q, requote] = useLive(key, () => liveQuote(chainId, tIn!, tOut!, amountRaw!, recipient, slip));
  // Any-token mode: price only here; review and signing happen on the website (deep link with addresses + amount).
  const [aq] = useLive(pairOk && anyMode ? `aq:${chainId}:${tIn!.id}:${tOut!.id}:${amountRaw}:${slip}` : null, () => anyRoute(chainId, tIn!, tOut!, amountRaw!, slip));
  const riskIn = useLive(tIn && needsCheck(tIn) ? `risk:${chainId}:${tIn.address}` : null, () => riskReport(chainId, tIn!.address))[0];
  const riskOut = useLive(tOut && needsCheck(tOut) ? `risk:${chainId}:${tOut.address}` : null, () => riskReport(chainId, tOut!.address))[0];
  const riskSides = [tIn && needsCheck(tIn) ? riskIn : null, tOut && needsCheck(tOut) ? riskOut : null].filter((x): x is NonNullable<typeof x> => !!x);
  const gate = riskAllows(riskSides.map((r) => (r.status === 'ok' ? r.data : undefined)), acked);
  // Average-price check (round 4): the pool price versus its 30-minute average, read with every price.
  const twap = anyMode ? (aq.status === 'ok' ? aq.data.twap : undefined) : q.status === 'ok' ? q.data.twap : undefined;
  const tGate = twapAllows(twap, twapAck);
  useEffect(() => setTwapAck(false), [key, inId, outId, amountRaw, slip]);
  const [note, setNote] = useState<string | null>(null);
  // Omega mode: sign here (Omega wallet or website handoff, chosen on the review), approval first when needed.
  const reviewOmega = async () => {
    if (!watch || !tIn || !tOut || !amountRaw || aq.status !== 'ok' || aq.data.mode !== 'omega' || !gate.allowed || !tGate.allowed) return;
    setBusy(true);
    setErr(null);
    setNote(null);
    try {
      const p = await prepareOmegaSwap(chainId, watch, tIn, tOut, amountRaw, aq.data, slip);
      if (!p.ok) return setErr(p.reason);
      const display = { ...p.job.display, ...twapDisplay(aq.data.twap) };
      const r = await send<{ job: Job }>('jobs.create', { ...p.job, display });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      if (p.note) setNote(p.note);
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr(e instanceof ClientError ? e.message : shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  const continueOnWeb = () => {
    if (!WEB_APP || !tIn || !tOut || !gate.allowed || !tGate.allowed) return;
    void chrome.tabs.create({ url: webSwapUrl(WEB_APP, { tokenIn: tIn.address, tokenOut: tOut.address, amount: debounced }) });
  };
  const [bal] = useLive(watch ? `bal:${chainId}:${watch}` : null, () => readBalances(chainId, watch!));
  const balIn = bal.status === 'ok' ? bal.data.items.find((i) => i.token.id === inId)?.raw ?? undefined : undefined;
  const now = useNow(1000, q.status === 'ok');
  const quote = q.status === 'ok' ? q.data.quote : undefined;
  const left = quote ? Math.max(0, Math.floor((quote.expiresAt - now) / 1000)) : 0;
  const expired = quote ? now >= quote.expiresAt : false;

  const review = async () => {
    if (q.status !== 'ok' || !watch || !tIn || !tOut) return;
    setBusy(true);
    setErr(null);
    try {
      const qq = q.data.quote;
      const tx = swapTx(chainId, qq, q.data.best.fee as FeeTier);
      if (!tGate.allowed) throw new Error(tGate.reason ?? 'Confirm the price warning first.');
      const display: Record<string, string> = { ...swapDisplay(qq, tIn, tOut, q.data.best.fee, chainId, q.data.provider, q.data.blockNumber, opensAt), ...twapDisplay(q.data.twap) };
      display.requote = JSON.stringify({ in: tIn.id, out: tOut.id, amt: qq.amountIn.toString(), slip });
      display.assetOut = tOut.id;
      const idem = `swap_${keccak256(new TextEncoder().encode(qq.quoteId)).slice(2, 34)}`;
      const r = await send<{ job: Job }>('jobs.create', {
        kind: 'swap',
        idempotencyKey: idem,
        material: { chainId, from: getAddress(watch), to: getAddress(tx.to), assetId: tIn.id, amountRaw: qq.amountIn.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), slippageBps: slip, providerId: 'uniswap-v3' },
        tx: { to: getAddress(tx.to), data: tx.data, value: tx.value.toString(), chainId },
        quote: { quoteId: qq.quoteId, expiresAt: qq.expiresAt, providerId: 'uniswap-v3' },
        summary: `Swap ${fmt(qq.amountIn, tIn.decimals)} ${tIn.symbol} → ${tOut.symbol}`,
        display,
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr(e instanceof ClientError ? e.message : shortErr(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="x-screen">
      <ScreenHeader title="Swap" kicker={<Maturity feature="public-swap" />} />
      {s.profile.demo ? <DemoBand /> : null}
      {!watch ? needWatch() : null}
      <div className="x-swap">
        <div className="x-pair">
          <AnyTokenField label="From" tokens={tokens} value={inId} onChange={(t) => { addToken(t); if (t.id === outId) setOutId(inId); setInId(t.id); }} chainId={chainId} testId="x-swap-in" />
          <button type="button" className="x-flip" aria-label="Swap direction" onClick={() => { setInId(outId); setOutId(inId); }}>
            ⇅
          </button>
          <AnyTokenField label="To" tokens={tokens} noNative={!ethOutOk} value={outId} onChange={(t) => { addToken(t); if (t.id === inId) setInId(outId); setOutId(t.id); }} chainId={chainId} testId="x-swap-out" />
        </div>
        {[tIn && needsCheck(tIn) ? { t: tIn, r: riskIn } : null, tOut && needsCheck(tOut) ? { t: tOut, r: riskOut } : null].map((x) =>
          x ? (
            <RiskBox
              key={x.t.id}
              token={x.t as AnyTokenDef}
              {...(x.r.status === 'ok' ? { report: x.r.data } : {})}
              {...(x.r.status === 'error' ? { error: x.r.error } : {})}
              acked={acked.has(x.t.address)}
              onAck={(on) => setAcked((p) => { const n = new Set(p); if (on) n.add(x.t.address); else n.delete(x.t.address); return n; })}
            />
          ) : null,
        )}
        {tIn ? <AmountInput value={text} onChange={(t) => setText(t)} decimals={tIn.decimals} symbol={tIn.symbol} symbolIcon={<TokenMark chainId={chainId} address={tIn.address} symbol={tIn.symbol} name={tIn.name} trusted={tIn.checked} size={22} />} {...(balIn !== undefined ? { balance: balIn } : {})} isNativeGasAsset={tIn.address === 'native'} gasReserve={tIn.address === 'native' ? 200_000_000_000_000n : 0n} /> : null}
        <div className="x-slip" role="radiogroup" aria-label="Slippage tolerance: how much the price may move before the swap stops">
          <span className="x-micro" title="Slippage tolerance">Price can move by</span>
          {[10, 50, 100].map((b) => (
            <button key={b} type="button" role="radio" aria-checked={slip === b} className="x-seg" onClick={() => setSlip(b)}>
              {(b / 100).toFixed(b < 100 ? 1 : 0)}%
            </button>
          ))}
        </div>
      </div>

      <Section title="Best price" aside={q.status === 'ok' ? <span className={`x-count ${left <= 5 ? 'is-low' : ''}`} role="timer">{expired ? 'Price expired' : `Price good for ${left} s`}</span> : null}>
        {anyMode ? (
          !pairOk ? (
            <Note tone="dotted">{tOut?.address === 'native' ? "You can't get plain ETH back here yet. Pick WETH (wrapped ETH) instead." : 'Type an amount to see the price.'}</Note>
          ) : aq.status === 'ok' ? (
            <RuledList aria-label="Price details">
              <Row label="You get (about)" value={`${fmt(aq.data.expectedOut, tOut!.decimals, 6)} ${tOut!.symbol}`} />
              <Row label="You get at least" value={`${fmt(aq.data.minAmountOut, tOut!.decimals, 6)} ${tOut!.symbol}`} />
              <Row label="Price impact" value={aq.data.priceImpactBps === null ? 'Could not be measured' : `${(aq.data.priceImpactBps / 100).toFixed(2)}%`} />
              <Row label="Swapped via" value={aq.data.legLabels.join(' → ')} data={false} />
              <Row label="Omega fee" value={aq.data.feeText} data={false} />
              <Row label="Average price (30 min)" value={twapDisplay(aq.data.twap).priceCheck ?? 'Couldn’t check'} data={false} />
            </RuledList>
          ) : aq.status === 'error' ? (
            <Note tone="signal">Couldn't get a price: {aq.error}</Note>
          ) : (
            <p className="x-loading" aria-live="polite">Looking for the best route across Uniswap pools…</p>
          )
        ) : !key ? (
          <Note tone="dotted">{tOut?.address === 'native' ? "You can't get plain ETH back here yet. Pick WETH (wrapped ETH) instead." : 'Type an amount to see the price.'}</Note>
        ) : q.status === 'loading' || q.status === 'idle' ? (
          <p className="x-loading" aria-live="polite">Getting the price from Uniswap…</p>
        ) : q.status === 'error' ? (
          <Note tone="signal">Couldn't get a price: {q.error}</Note>
        ) : (
          <QuoteRows data={q.data} tIn={tIn!} tOut={tOut!} chainId={chainId} expired={expired} opensAt={opensAt} />
        )}
        {twap ? <TwapNote t={twap} acked={twapAck} onAck={setTwapAck} /> : null}
      </Section>
      {err ? <Note tone="signal">{err}</Note> : null}
      {anyMode ? (
        <div className="x-actions">
          {aq.status === 'ok' && aq.data.mode === 'quote_only' ? <Note tone="dotted"><span data-testid="x-price-only">{aq.data.priceOnlyReason ?? ANY_TEXT.quoteOnly}</span> You can see the price, but you can't swap on this route yet.</Note> : null}
          {aq.status === 'ok' && aq.data.mode === 'direct' ? <p className="x-fine">{ANY_TEXT.noOmegaFee}</p> : null}
          {aq.status === 'ok' && aq.data.mode === 'omega' ? <p className="x-fine" data-testid="x-via-omega">{ANY_TEXT.viaOmega}</p> : null}
          {!gate.allowed && riskSides.length ? <p className="x-fine" data-testid="x-risk-reason">{gate.reason}</p> : null}
          {!tGate.allowed ? <p className="x-fine" data-testid="x-twap-reason">{tGate.reason}</p> : null}
          {note ? <Note tone="dotted">{note}</Note> : null}
          {aq.status === 'ok' && aq.data.mode === 'omega' ? (
            <>
              <Button variant="ink" onClick={() => void reviewOmega()} disabled={!watch || busy || s.profile.demo || !pairOk || !gate.allowed || !tGate.allowed} busy={busy} arrow data-testid="x-swap-review-omega">
                Review swap
              </Button>
              <p className="x-fine">{REVIEW_NEXT_TEXT}</p>
            </>
          ) : null}
          {aq.status === 'ok' && aq.data.mode === 'direct' ? (
            <>
              <Button variant="ink" onClick={continueOnWeb} disabled={!WEB_APP || !pairOk || !gate.allowed || !tGate.allowed} arrow data-testid="x-swap-web">
                Continue on the Omega website
              </Button>
              <p className="x-fine">{WEB_APP ? 'Until the Omega swap contract opens, this route runs straight on Uniswap from the website. You check everything and sign there.' : "This version can't open the Omega website yet."}</p>
            </>
          ) : null}
        </div>
      ) : (
      <div className="x-actions">
        {expired ? (
          <Button variant="ink" onClick={requote} arrow>
            Get a new price
          </Button>
        ) : (
          <Button variant="ink" onClick={() => void review()} disabled={q.status !== 'ok' || !watch || busy || s.profile.demo || !tGate.allowed} busy={busy} arrow>
            Review swap
          </Button>
        )}
        <p className="x-fine">{REVIEW_NEXT_TEXT}</p>
      </div>
      )}
    </div>
  );
}

/** Average-price warning on the swap screen (round 4); a move against the user needs "continue anyway". */
function TwapNote({ t, acked, onAck }: { t: TwapCheck; acked: boolean; onAck: (on: boolean) => void }) {
  const w = twapWarningText(t);
  if (!w) return null;
  return (
    <div data-testid="x-twap-note" data-status={t.status}>
      <Note tone={w.tone === 'warn' ? 'signal' : 'dotted'}>
        <b>{w.title}.</b> {w.body}
        {t.needsConfirm ? (
          <label className="x-row" style={{ marginTop: 6, display: 'flex', gap: 6 }}>
            <input type="checkbox" checked={acked} onChange={(e) => onAck(e.target.checked)} data-testid="x-twap-ack" />
            <span>Continue anyway: I understand the price just moved against me.</span>
          </label>
        ) : null}
      </Note>
    </div>
  );
}

function swapDisplay(q: any, tIn: TokenDef, tOut: TokenDef, fee: number, chainId: number, provider: string, block: bigint, opensAt: number | null = null): Record<string, string> {
  const net = q.fees.find((f: any) => f.kind === 'network');
  const prov = q.fees.find((f: any) => f.kind === 'provider');
  return {
    amount: `${fmt(q.amountIn, tIn.decimals, 6)} ${tIn.symbol}`,
    expected: `${fmt(q.expectedAmountOut, tOut.decimals, 6)} ${tOut.symbol}`,
    minReceived: `${fmt(q.minimumReceived, tOut.decimals, 6)} ${tOut.symbol}`,
    slippage: `${(q.slippageBps / 100).toFixed(2)}% · price impact ${(q.priceImpactBps / 100).toFixed(2)}%`,
    feeProvider: prov ? `${fmt(prov.amount, prov.token.decimals, 8)} ${prov.token.symbol} (LP fee ${fee / 10_000}%)` : 'Unknown',
    feeNetwork: net ? `≤ ${fmt(net.amount, 18, 8)} ETH (${net.precision})` : 'Unknown',
    feeOmega: `None on this route (straight to Uniswap).${opensAt ? ` ${omegaOpensText(opensAt)}` : ''}`,
    route: `Uniswap v3 · fee tier ${fee / 10_000}% · SwapRouter02`,
    tokens: `${tIn.symbol} ${tIn.address === 'native' ? 'native' : tIn.address} → ${tOut.symbol} ${tOut.address}`,
    permissions: tIn.address === 'native' ? 'None requested' : `Permission to spend exactly ${fmt(q.amountIn, tIn.decimals, 6)} ${tIn.symbol} (Uniswap SwapRouter02), checked separately`,
    balanceChange: `−${fmt(q.amountIn, tIn.decimals, 6)} ${tIn.symbol}; +≥${fmt(q.minimumReceived, tOut.decimals, 6)} ${tOut.symbol}`,
    quotedAt: `block ${block} · ${provider}`,
    privacy: 'Public: everyone can see this swap',
    chain: `${getReadableChain(chainId)?.name ?? chainId} · ${chainId}`,
  };
}

function QuoteRows({ data, tIn, tOut, chainId, expired, opensAt }: { data: Awaited<ReturnType<typeof liveQuote>>; tIn: TokenDef; tOut: TokenDef; chainId: number; expired: boolean; opensAt: number | null }) {
  const qq = data.quote;
  const d = swapDisplay(qq, tIn, tOut, data.best.fee, chainId, data.provider, data.blockNumber, opensAt);
  return (
    <Receipt title="Price from Uniswap" {...(expired ? { stamp: <Stamp kind="stale" size="sm" detail="expired" /> } : {})} pending={false}>
      <RuledList dense>
        <Row label="You pay" value={d.amount} />
        <Row label="You get about" value={d.expected} />
        <Row label="You get at least" value={d.minReceived} className="om-row--strong" />
        <Row label="Price can move by" value={d.slippage} />
        <Row label="Swapped via" value={d.route} data={false} />
        <Row label="Tokens" value={<VerifiedTokens tIn={tIn} tOut={tOut} chainId={chainId} />} data={false} />
        <Row label="Uniswap fee" value={d.feeProvider} />
        <Row label="Network fee" value={d.feeNetwork} />
        <Row label="Omega fee" value={d.feeOmega} />
        <Row label="Average price (30 min)" value={twapDisplay(data.twap).priceCheck ?? 'Couldn’t check'} data={false} />
        <Row label="Who can see it" value="Everyone: amounts, addresses and timing are public" data={false} />
      </RuledList>
      <Source provider={data.provider} block={data.blockNumber} at={qq.createdAt} extra="Uniswap price check" />
    </Receipt>
  );
}

function VerifiedTokens({ tIn, tOut, chainId }: { tIn: TokenDef; tOut: TokenDef; chainId: number }) {
  const one = (t: TokenDef) =>
    t.address === 'native' ? (
      <span className="x-tchip">
        <TokenMark chainId={chainId} address="native" symbol={t.symbol} name={t.name} size={18} /> {t.symbol} · native
      </span>
    ) : (
      <span className="x-tchip">
        <TokenMark chainId={chainId} address={t.address} symbol={t.symbol} name={t.name} size={18} /> {t.symbol} <TokenTag chainId={chainId} address={t.address} symbol={t.symbol} name={t.name} /> · <ExtLink href={explorerAddressUrl(chainId, t.address) ?? '#'}>{`${t.address.slice(0, 6)}…${t.address.slice(-4)}`}</ExtLink> <span className="x-micro">evidence {t.evidence}</span>
      </span>
    );
  return (
    <span className="x-stack">
      {one(tIn)}
      {one(tOut)}
    </span>
  );
}

/** The tokens a reviewed job moves: picture, symbol, tag and address (never hidden). */
function JobTokens({ job, display }: { job: Job; display: Record<string, string> }) {
  const toks = jobTokens(job.material, display);
  if (!toks.length) return null;
  return (
    <Row
      label={toks.length > 1 ? 'Tokens' : 'Token'}
      value={
        <span className="x-tchips" data-testid="job-tokens">
          {toks.map((t) => (
            <TokenChip key={`${t.chainId}:${t.address}`} t={t} size={20} address="full" />
          ))}
        </span>
      }
      data={false}
    />
  );
}

// ---------------------------------------------------------------------------------------------------- Job review
export function JobReview({ jobId }: { jobId: string }) {
  const { snap } = useApp();
  const nav = useNav();
  const entry = snap!.jobs.find((j) => j.job.id === jobId);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<{ url: string; expiresAt: number } | null>(null);
  const [changes, setChanges] = useState<MaterialChange[]>([]);
  const [signOpen, setSignOpen] = useState(false);
  if (!entry) {
    return (
      <div className="x-screen">
        <ScreenHeader title="Review" />
        <Note tone="dotted">This transaction is no longer on this device.</Note>
      </div>
    );
  }
  const { job, display = {} } = entry;
  const chain = getReadableChain(job.material.chainId);
  /** Confirm the reviewed digest, then let the user pick how to sign (sheet). */
  const authorize = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (job.state === 'review') await send('jobs.event', { jobId, event: { type: 'USER_CONFIRMED', reviewedDigest: materialDigest(job.material) } });
      setSignOpen(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const viaWebsite = async () => {
    setErr(null);
    try {
      const h = await send<{ url: string; expiresAt: number }>('jobs.handoff', { jobId });
      setHandoff(h);
      void chrome.tabs.create({ url: h.url });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const reject = async () => {
    try {
      await send('jobs.event', { jobId, event: { type: 'USER_REJECTED' } });
    } catch {
      /* already final */
    }
    nav.go('home');
  };
  const requote = async () => {
    // Material change path: fetch a fresh quote with the same inputs, open a NEW job, show what changed.
    setBusy(true);
    setErr(null);
    try {
      const p = JSON.parse(display.requote ?? '{}') as { in: string; out: string; amt: string; slip: number };
      const tokens = tokensFor(job.material.chainId);
      const tIn = tokens.find((t) => t.id === p.in)!;
      const tOut = tokens.find((t) => t.id === p.out)!;
      const r = await liveQuote(job.material.chainId, tIn, tOut, BigInt(p.amt), job.material.from as `0x${string}`, p.slip);
      const tx = swapTx(job.material.chainId, r.quote, r.best.fee as FeeTier);
      const nd: Record<string, string> = { ...swapDisplay(r.quote, tIn, tOut, r.best.fee, job.material.chainId, r.provider, r.blockNumber), ...twapDisplay(r.twap) };
      nd.requote = display.requote!;
      nd.assetOut = tOut.id;
      const diff: MaterialChange[] = (['expected', 'minReceived', 'feeProvider', 'feeNetwork', 'route'] as const).filter((k) => nd[k] !== display[k]).map((k) => ({ field: k === 'minReceived' ? 'You get at least' : k === 'feeProvider' ? 'Provider fee' : k === 'feeNetwork' ? 'Network fee' : k[0]!.toUpperCase() + k.slice(1), from: display[k] ?? 'n/a', to: nd[k]! }));
      await send('jobs.event', { jobId, event: { type: 'CANCEL' } }).catch(() => undefined);
      const n = await send<{ job: Job }>('jobs.create', {
        kind: 'swap',
        idempotencyKey: `swap_${keccak256(new TextEncoder().encode(r.quote.quoteId)).slice(2, 34)}`,
        material: { ...job.material, calldataHash: keccak256(tx.data), valueRaw: tx.value.toString() },
        tx: { to: getAddress(tx.to), data: tx.data, value: tx.value.toString(), chainId: job.material.chainId },
        quote: { quoteId: r.quote.quoteId, expiresAt: r.quote.expiresAt, providerId: 'uniswap-v3' },
        summary: entry.summary,
        display: nd,
      });
      if (n.job.state !== 'review') await send('jobs.event', { jobId: n.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: n.job.id });
      setChanges(diff);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const post = ['submitted', 'confirming', 'finalized', 'failed', 'source_submitted', 'source_finalized', 'replaced', 'dropped'].includes(job.state);
  if (post || job.state === 'rejected') return <JobStatus entry={entry} />;

  return (
    <div className="x-screen x-screen--review">
      <ScreenHeader title="Review" kicker={`${kindWord(job.kind)} · ${stateWord(job.state)}`} />
      {display.priceWarning ? (
        <Note tone="signal">
          <span data-testid="x-twap-review">{display.priceWarning}</span>
        </Note>
      ) : null}
      {display.warning ? (
        <Note tone="signal">
          <span data-testid="x-review-warning">{display.warning}</span>
        </Note>
      ) : null}
      <TxReview
        action={entry.summary}
        origin="Omega extension · this device"
        account={job.material.from}
        chain={chain ? `${chain.name} · ${chain.id}` : String(job.material.chainId)}
        recipient={job.material.recipient ?? (job.kind === 'swap' ? `You (${job.material.from.slice(0, 6)}…${job.material.from.slice(-4)})` : job.material.to)}
        amount={display.amount ?? job.material.amountRaw}
        balanceChange={display.balanceChange ? display.balanceChange.split('; ').map((v, i) => ({ label: i === 0 ? 'Out' : 'In', value: v })) : []}
        permissions={display.permissions && display.permissions !== 'None requested' ? [display.permissions] : []}
        feeProvider={display.feeProvider ?? 'Not applicable'}
        feeNetwork={display.feeNetwork ?? 'Estimate unavailable'}
        feeOmega={display.feeOmega ?? '0'}
        slippage={display.slippage ?? 'Not applicable'}
        minReceived={display.minReceived ?? 'Not applicable'}
        {...(job.quote ? { expiresAt: job.quote.expiresAt } : { expiresAt: job.updatedAt + 15 * 60_000 })}
        signingMethod={SIGNING}
        onReject={() => void reject()}
        onAuthorize={() => void authorize()}
        onRequote={display.requote ? () => void requote() : undefined}
        materialChanges={changes}
        onReviewed={() => setChanges([])}
        signing={busy || job.state === 'authorizing'}
      >
        <RuledList dense>
          <JobTokens job={job} display={display} />
          {display.route ? <Row label="Route" value={display.route} data={false} /> : null}
          {display.unlock ? <Row label="Unlock" value={display.unlock} /> : null}
          {display.irreversible ? <Row label="Can it be undone?" value={display.irreversible} data={false} /> : null}
          {display.terms ? <Row label="Terms" value={display.terms} data={false} /> : null}
          {display.simulation ? <Row label="Test run" value={display.simulation} data={false} /> : null}
          {display.checks ? <Row label="Calldata check" value={display.checks} data={false} /> : null}
          {display.analysis ? <Row label="Our check" value={display.analysis} data={false} /> : null}
          <Row label="Contract" value={<Address address={job.material.to} full copy={false} />} />
          <Row label="Transaction data" value={`${job.material.calldataHash?.slice(0, 18)}… (keccak fingerprint of the calldata)`} />
          {display.quotedAt ? <Row label="Price from" value={display.quotedAt} /> : null}
          {display.priceCheck ? <Row label="Average price (30 min)" value={display.priceCheck} data={false} /> : null}
        </RuledList>
      </TxReview>
      {job.state === 'authorizing' && !signOpen ? (
        <div className="g-card" style={{ marginTop: 12 }}>
          <b className="g-h2">Ready to sign</b>
          <p className="g-sub" style={{ marginTop: 4 }}>You checked it. Choose how to sign.</p>
          <Button variant="ink" onClick={() => setSignOpen(true)} data-testid="sign-open">
            Choose how to sign
          </Button>
        </div>
      ) : null}
      {err && !signOpen ? <Note tone="signal">{err}</Note> : null}
      <SignSheet open={signOpen} onClose={() => setSignOpen(false)} job={job} handoff={handoff} onWebsite={() => void viaWebsite()} err={err} />
    </div>
  );
}

/**
 * How to sign a reviewed transaction:
 *  1. Omega wallet (keys in this extension): signs and sends here, after the same review.
 *  2. Your own wallet on the Omega website (single-use handoff link; status comes back here automatically).
 */
function SignSheet({ open, onClose, job, handoff, onWebsite, err }: { open: boolean; onClose: () => void; job: Job; handoff: { url: string; expiresAt: number } | null; onWebsite: () => void; err: string | null }) {
  const { snap } = useApp();
  const s = snap!;
  const w = s.wallet;
  const own = !!w?.accounts.some((a) => a.address.toLowerCase() === job.material.from.toLowerCase());
  // Base jobs go to the website only where this build offers Base jobs (the same rule as signing them here).
  const baseOff = (job.material.chainId === BASE_CHAIN_ID || isNextChain(job.material.chainId)) && !remoteJobChains(FLAVOUR).includes(job.material.chainId);
  const [mode, setMode] = useState<'pick' | 'wallet' | 'web'>('pick');
  const [busy, setBusy] = useState(false);
  const [werr, setWerr] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const fee = useFeeCap(open && mode === 'wallet' && own && !w?.locked && !job.txHash ? { jobId: job.id } : null);
  const sym = getReadableChain(job.material.chainId)?.nativeCurrency?.symbol ?? 'ETH';
  useEffect(() => {
    if (!open) {
      setMode('pick');
      setWerr(null);
    }
  }, [open]);
  const signHere = async () => {
    setBusy(true);
    setWerr(null);
    try {
      if (fee.capWei === undefined) throw new Error('Network fee not known yet. Try again.');
      const r = await send<{ txHash: string }>('jobs.signLocal' as never, { jobId: job.id, maxFeeWei: fee.capWei.toString() } as never);
      setHash(r.txHash);
    } catch (e) {
      setWerr(e instanceof ClientError && e.code === 'locked' ? 'Your wallet locked. Unlock it and try again.' : (e as Error).message);
      if (e instanceof ClientError && /network fees rose/.test(e.message)) fee.reload();
    } finally {
      setBusy(false);
    }
  };
  const sent = !!job.txHash || !!hash;
  const sentry = s.jobs.find((x) => x.job.id === job.id);
  const stoks = jobTokens(job.material, sentry?.display);
  return (
    <Sheet open={open} onClose={onClose} title={sent ? 'Sent' : mode === 'web' ? 'Sign on the website' : mode === 'wallet' ? 'Sign with Omega wallet' : 'How do you want to sign?'} testId="sign-sheet">
      {sent ? (
        <>
          <Done title="On its way">
            <p className="g-sub" style={{ margin: 0 }}>Sent to the network. We'll show when it's confirmed.</p>
          </Done>
          <Button variant="ink" onClick={onClose}>Done</Button>
        </>
      ) : mode === 'pick' ? (
        <>
          {sentry ? (
            <div className="x-signsum">
              {stoks.length >= 2 ? <TokenPair a={stoks[0]!} b={stoks[1]!} size={34} /> : stoks.length === 1 ? <TokenMark {...stoks[0]!} size={30} /> : null}
              <b>{sentry.summary}</b>
            </div>
          ) : null}
          <button type="button" className={`g-opt ${own ? 'g-opt--ink' : ''}`} disabled={!own} onClick={() => setMode('wallet')} data-testid="sign-wallet">
            <span className="g-opt__ic"><Icon name="wallet" /></span>
            <span>
              <b>Omega wallet</b>
              <small>{own ? 'Sign and send right here.' : w ? 'This account is not in your Omega wallet.' : 'Create or import a wallet to sign here.'}</small>
            </span>
            <Icon name="chevron" size={14} />
          </button>
          <button type="button" className={`g-opt ${!own ? 'g-opt--ink' : ''}`} disabled={!s.handoffAvailable || baseOff} onClick={() => { setMode('web'); onWebsite(); }} data-testid="sign-web">
            <span className="g-opt__ic"><Icon name="globe" /></span>
            <span>
              <b>My other wallet</b>
              <small>{baseOff ? remoteReason(job.material.chainId, 'send') : s.handoffAvailable ? 'Opens the Omega website. Sign there with the wallet you use (MetaMask, Rabby, …). The result comes back here.' : HANDOFF_OFF_TEXT}</small>
            </span>
            <Icon name="chevron" size={14} />
          </button>
          <p className="x-fine">Whichever you pick, you sign exactly what you just checked. Nothing is sent until you approve.</p>
        </>
      ) : mode === 'wallet' ? (
        <>
          {w?.locked ? (
            <UnlockWallet compact />
          ) : (
            <>
              <div className="g-group" style={{ padding: '2px 14px' }}>
                <RuledList dense>
                  <Row label="From" value={<Address address={job.material.from} copy={false} />} />
                  <JobTokens job={job} display={s.jobs.find((x) => x.job.id === job.id)?.display ?? {}} />
                  <Row label="Network" value={getReadableChain(job.material.chainId)?.name ?? String(job.material.chainId)} data={false} />
                  <Row
                    label="Network fee"
                    value={fee.status === 'ok' ? <b data-testid="sign-fee">At most {fmt(fee.capWei!, 18, 8)} {sym}</b> : fee.status === 'error' ? <span>Couldn't get the fee: {fee.error} <button type="button" className="om-linkbtn" onClick={fee.reload}>Try again</button></span> : 'Checking the network…'}
                    hint={fee.dataFeeWei ? `Includes ${getReadableChain(job.material.chainId)?.name ?? 'this network'}’s data fee (${fee.dataFeeWei < 10_000_000_000n ? `under 0.00000001 ${sym}` : `about ${fmt(fee.dataFeeWei, 18, 8)} ${sym} at most`}). Usually much less. Omega won't sign if fees rise above this.` : "Usually much less. Omega won't sign if fees rise above this."}
                    data={false}
                  />
                </RuledList>
              </div>
              {werr ? <Note tone="signal">{werr}</Note> : null}
              {busy ? (
                <div className="g-working" role="status">
                  <OmegaMark size={36} breathe />
                  <p className="x-fine">Signing on this computer and sending to the network…</p>
                </div>
              ) : null}
              <Button variant="ink" busy={busy} disabled={busy || fee.status !== 'ok'} onClick={() => void signHere()} data-testid="sign-wallet-go">
                Sign and send
              </Button>
            </>
          )}
          <Button variant="quiet" onClick={() => setMode('pick')}>Back</Button>
        </>
      ) : (
        <>
          <Done wait title="Waiting for your wallet">
            <p className="g-sub" style={{ margin: 0 }}>We opened the Omega website in a new tab. Connect your wallet there and check it shows the same thing. When your wallet sends it, this updates by itself.</p>
          </Done>
          {err ? <Note tone="signal">{err}</Note> : null}
          {handoff ? (
            <Button variant="outline" onClick={() => void chrome.tabs.create({ url: handoff.url })}>
              Open the website again
            </Button>
          ) : null}
          <Button variant="quiet" onClick={onClose}>Close</Button>
        </>
      )}
    </Sheet>
  );
}

function JobStatus({ entry }: { entry: { job: Job; summary: string; display?: Record<string, string> } }) {
  const { job } = entry;
  const final = job.state === 'finalized' || job.state === 'source_finalized';
  const failed = ['failed', 'rejected', 'dropped', 'replaced'].includes(job.state);
  const url = job.txHash ? explorerTxUrl(job.material.chainId, job.txHash) : undefined;
  return (
    <div className="x-screen">
      <ScreenHeader title="Status" kicker={kindWord(job.kind)} />
      <Receipt title={entry.summary} pending={!final && !failed} stamp={final ? <Stamp kind="final" size="sm" {...(job.confirmedBlock ? { detail: `BLOCK ${job.confirmedBlock}` } : {})} /> : failed ? <Stamp kind="unknown" size="sm" detail={stateWord(job.state)} /> : undefined}>
        <RuledList dense>
          <Row label="Status" value={stateWord(job.state)} data={false} />
          <Row label="Transaction" value={url ? <ExtLink href={url}>{`${job.txHash!.slice(0, 10)}…${job.txHash!.slice(-6)}`}</ExtLink> : 'n/a'} />
          {job.confirmedBlock ? <Row label="Block" value={job.confirmedBlock} /> : null}
          <Row label="Updated" value={new Date(job.updatedAt).toLocaleString()} />
          {job.error ? <Row label="Error" value={job.error.message} data={false} /> : null}
        </RuledList>
        <ol className="x-stages" aria-label="Stages">
          {job.history.map((h, i) => (
            <li key={i} className={`x-stage x-stage--${h.to}`}>
              <span className="x-micro">{new Date(h.at).toLocaleTimeString()}</span> {stateWord(h.to)}
            </li>
          ))}
        </ol>
      </Receipt>
      {job.flow === 'bridge' ? <BridgeRecovery job={job} /> : null}
      <Note>We check the network every 30 seconds until it is confirmed. Nothing is ever re-sent or re-signed automatically.</Note>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Send
export function Send({ embedded }: { embedded?: boolean } = {}) {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  const assets = tokensFor(chainId);
  const [assetId_, setAssetId] = useState(assets[0]?.id ?? '');
  const asset = assets.find((t) => t.id === assetId_) ?? assets[0];
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [bal] = useLive(watch ? `bal:${chainId}:${watch}` : null, () => readBalances(chainId, watch!));
  const held = bal.status === 'ok' && asset ? bal.data.items.find((i) => i.token.id === asset.id)?.raw ?? undefined : undefined;
  const isNative = !asset || asset.address === 'native';
  const validTo = isAddress(to.trim(), { strict: true });
  const self = validTo && watch && to.trim().toLowerCase() === watch.toLowerCase();
  const prepare = async () => {
    if (!watch || !raw || !validTo || !asset) return;
    setErr(null);
    try {
      const recipient = getAddress(to.trim());
      // SEC-V-01: a vault or agent wallet that exists on another chain only is refused (the send would be stuck).
      if (!getReadableChain(chainId)?.testnet) {
        const readers: Record<number, ReturnType<typeof rc> | undefined> = {};
        for (const id of Object.keys(OMEGA_DEPLOYMENTS).map(Number)) if (id !== chainId && omegaAccountFactories(id).length && getReadableChain(id) && !getReadableChain(id)!.testnet) readers[id] = rc(id);
        const g = await checkOmegaAccountChain({ to: recipient, destChainId: chainId, dest: rc(chainId), readers }).catch(() => null);
        if (g && !g.ok) throw new Error(g.message);
      }
      const sym = asset.symbol;
      const dec = asset.decimals;
      // Omega fee on a plain send (PUBLIC_SEND, starts at 0): a direct transfer unless the live rate is above 0.
      // Base: always a plain transfer with no Omega fee (same as the web app).
      const onBase = chainId === BASE_CHAIN_ID || isNextChain(chainId);
      const f = onBase ? { bps: 0, deployed: false, charger: undefined as `0x${string}` | undefined } : await resolveOmegaFee(rc(chainId), 'PUBLIC_SEND');
      const line = onBase ? { charged: false, text: `None (a plain transfer on ${remoteName(chainId)})`, net: raw } : omegaFeeLine({ product: 'PUBLIC_SEND', amount: raw, bps: f.bps, deployed: f.deployed, format: (x) => `${fmt(x, dec, 8)} ${sym}` });
      if (line.charged && !f.charger) throw new Error('The Omega send contract is not known on this network, so this send cannot run.');
      if (line.charged && !isNative) {
        // Token send with an Omega fee: the send contract pulls the token, so it needs an exact permission first.
        const token = getAddress(asset.address);
        const spender = getAddress(f.charger!);
        const allowance = (await readErc20Allowance(rc(chainId), token, getAddress(watch), spender)).raw;
        if (allowance < raw) {
          const ap = buildExactApprovalTx(token, spender, raw);
          const r = await send<{ job: Job }>('jobs.create', {
            kind: 'approve',
            idempotencyKey: newId('send_approve_x'),
            material: { chainId, from: getAddress(watch), to: token, recipient: spender, assetId: `${chainId}:${asset.address.toLowerCase()}`, amountRaw: raw.toString(), valueRaw: '0', calldataHash: keccak256(ap.data) },
            tx: { to: token, data: ap.data, value: '0', chainId },
            summary: `Let the Omega send contract spend exactly ${fmt(raw, dec)} ${sym}`,
            display: { amount: `Permission to spend exactly ${fmt(raw, dec, 8)} ${sym}`, permissions: `Omega send contract (${spender}) may spend exactly this much ${sym}, never unlimited`, feeProvider: 'None', feeOmega: `None for this step. On the send: ${line.text}`, route: `Step 1 of 2 · then: send ${sym} to ${recipient}` },
          });
          if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
          setErr(null);
          setNote('Step 1 of 2: allow the Omega send contract to spend exactly this amount. Once it has gone through, tap Review transfer again.');
          nav.go({ name: 'job', param: r.job.id });
          return;
        }
      }
      const via = line.charged && f.charger ? buildPublicSendViaOmega(chainId, f.charger, { asset: isNative ? null : getAddress(asset.address), amount: raw, to: recipient, maxFeeBps: f.bps, deadline: feeDeadline() }) : null;
      const tx = via
        ? { to: getAddress(via.to), data: via.data as Hex, value: via.value }
        : isNative
          ? { to: recipient, data: '0x' as Hex, value: raw }
          : { to: getAddress(asset.address), data: encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: 'transfer', args: [recipient, raw] }), value: 0n };
      // Base: test run, gas (below Base's 2^24 cap) and the data fee before the review (the web app's Base send checks).
      const pre = onBase ? await preSignCheck(chainId, getAddress(watch), tx) : null;
      const r = await send<{ job: Job }>('jobs.create', {
        kind: 'transfer',
        idempotencyKey: newId('send_x'),
        material: { chainId, from: getAddress(watch), to: tx.to, recipient, assetId: `${chainId}:${isNative ? 'native' : asset.address.toLowerCase()}`, amountRaw: raw.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data) },
        tx: { to: tx.to, data: tx.data, value: tx.value.toString(), chainId },
        summary: `Send ${fmt(raw, dec)} ${sym}`,
        display: { amount: `${fmt(raw, dec, 8)} ${sym}`, balanceChange: `−${fmt(raw, dec, 8)} ${sym}`, permissions: 'None requested', feeProvider: 'Not applicable', feeNetwork: pre?.feeNetwork ?? 'Set by your wallet', ...(pre ? { simulation: pre.simulation } : {}), feeOmega: line.text, slippage: 'Not applicable', minReceived: via ? `${fmt(line.net, dec, 8)} ${sym} to ${recipient}` : 'Not applicable', ...(via ? { route: `Omega send contract ${getAddress(via.to)}: takes the Omega fee and sends the rest to ${recipient} in the same transaction` } : !isNative ? { route: `${sym} token contract ${getAddress(asset.address)}: transfer(${recipient}, ${raw})` } : {}) },
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className={embedded ? undefined : "x-screen"}>
      {embedded ? null : <ScreenHeader title="Send" kicker={`${getReadableChain(chainId)?.name} · ${chainId}`} />}
      {s.profile.demo ? <DemoBand /> : null}
      {!watch ? needWatch() : null}
      {assets.length > 1 ? (
        <div className="x-slip" role="radiogroup" aria-label="What to send">
          {assets.map((t) => (
            <button key={t.id} type="button" role="radio" aria-checked={t.id === asset?.id} className="x-seg x-seg--tok" onClick={() => { setAssetId(t.id); setText(''); setRaw(null); }} data-testid={`x-send-asset-${t.symbol}`} {...(t.address !== 'native' ? { title: t.address } : {})}>
              <TokenMark chainId={chainId} address={t.address} symbol={t.symbol} name={t.name} size={18} />
              {t.symbol}
            </button>
          ))}
        </div>
      ) : null}
      <Field label="Recipient" hint="Paste the full address. Check the first and last characters in the box below match." error={to && !validTo ? 'Not a valid address, or it has a typo' : self ? 'This is the address you are sending from.' : undefined}>
        {(p) => <input {...p} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} autoComplete="off" placeholder="0x" data-testid="x-send-to" />}
      </Field>
      {validTo ? <Address address={to.trim()} label="Recipient" full copy={false} /> : null}
      <AmountInput key={asset?.id} value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); }} decimals={asset?.decimals ?? 18} symbol={asset?.symbol ?? 'ETH'} {...(asset ? { symbolIcon: <TokenMark chainId={chainId} address={asset.address} symbol={asset.symbol} name={asset.name} size={22} /> } : {})} {...(held !== undefined ? { balance: held } : {})} isNativeGasAsset={isNative} gasReserve={isNative ? 200_000_000_000_000n : 0n} />
      {note ? <Note tone="dotted">{note}</Note> : null}
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!watch || !validTo || !raw || !!self || s.profile.demo} onClick={() => void prepare()} data-testid="x-send-review">
          Review transfer
        </Button>
      </div>
    </div>
  );
}

const ERC20_TRANSFER_ABI = [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;

export function Receive({ embedded }: { embedded?: boolean } = {}) {
  const { snap } = useApp();
  const s = snap!;
  const chain = getReadableChain(s.profile.chainId);
  const addr = s.profile.demo ? DEMO.address : s.profile.watch?.address;
  return (
    <div className={embedded ? undefined : "x-screen"}>
      {embedded ? null : <ScreenHeader title="Receive" kicker={`${chain?.name} · ${chain?.id}`} />}
      {s.profile.demo ? <DemoBand /> : null}
      {!addr ? (
        needWatch()
      ) : (
        <div className="x-receive">
          <QR value={addr} caption={`${chain?.name} (${chain?.id})`} size={176} />
          <span className="x-recvtoks" aria-label={`Tokens on ${chain?.name ?? 'this network'}`}>
            {tokensFor(s.profile.chainId).map((t) => (
              <span key={t.id} className="x-recvtok" {...(t.address !== 'native' ? { title: t.address } : {})}>
                <TokenMark chainId={s.profile.chainId} address={t.address} symbol={t.symbol} name={t.name} size={18} />
                {t.symbol}
              </span>
            ))}
          </span>
          <Address address={addr} label={s.profile.demo ? 'Demo address, do not send to it' : 'Your address'} full />
          <Note>
            Only send money on <b>{chain?.name}</b> ({chain?.id}) to this address. It is your normal wallet, not the Omega safe, so Omega does not protect what arrives here.
          </Note>
          {chain?.id === BASE_CHAIN_ID ? (
            <Note tone="dotted">
              Ask the sender to choose <b>Base</b> (chain 8453). ETH and tokens sent on another network arrive on that network, not on Base. Your address looks the same on many networks, but that doesn’t mean an exchange or app supports Base: check before you withdraw to it.
            </Note>
          ) : chain && isNextChain(chain.id) ? (
            <Note tone="dotted">
              Ask the sender to choose <b>{chain.name}</b> (chain {chain.id}). ETH and tokens sent on another network arrive on that network, not on {chain.name}. Your address looks the same on many networks, but that doesn’t mean an exchange or app supports {chain.name}: check before you withdraw to it.
            </Note>
          ) : null}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Bridge
const cname = (id: number) => getReadableChain(id)?.name ?? `chain ${id}`;
function periodText(d: CanonicalBridgeDeployment): string {
  const sec = confirmPeriodSeconds(d);
  return sec >= 86_400 ? `about ${(sec / 86_400).toFixed(1)} days` : `about ${Math.max(1, Math.round(sec / 60))} minutes plus the next network check`;
}

/** Create a reviewed job for a canonical-bridge call; signing happens on the web app (handoff), like every job here. */
async function bridgeJob(p: { kind: 'bridge' | 'bridge_claim' | 'bridge_redeem'; from: string; call: BuiltCall; amount: bigint; assetChain: number; destinationChainId?: number; recipient?: string; summary: string; display: Record<string, string> }): Promise<Job> {
  const data = p.call.data as Hex;
  const r = await send<{ job: Job }>('jobs.create', {
    kind: p.kind,
    idempotencyKey: newId(`${p.kind}_x`),
    material: { chainId: p.call.chainId, ...(p.destinationChainId ? { destinationChainId: p.destinationChainId } : {}), from: getAddress(p.from), to: getAddress(p.call.to), ...(p.recipient ? { recipient: getAddress(p.recipient) } : {}), assetId: `${p.assetChain}:native`, amountRaw: p.amount.toString(), valueRaw: p.call.value.toString(), calldataHash: keccak256(data), providerId: 'canonical' },
    tx: { to: getAddress(p.call.to), data, value: p.call.value.toString(), chainId: p.call.chainId },
    summary: p.summary,
    display: p.display,
  });
  if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
  return r.job;
}

export function Bridge() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const watch = s.profile.watch?.address;
  const chainId = s.profile.chainId;
  const d = canonicalBridgeDeployment(chainId);
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const bridges = s.jobs.filter((j) => j.job.kind === 'bridge' || j.job.kind === 'bridge_claim' || j.job.kind === 'bridge_redeem');
  const prepare = async () => {
    if (!watch || !raw || !d) return;
    setErr(null);
    try {
      // Omega fee (BRIDGE_OFFICIAL): through the Omega official-bridge contract once it is deployed and the rate is live.
      const f = await resolveOmegaFee(rc(chainId), 'BRIDGE_OFFICIAL');
      const line = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: raw, bps: f.bps, deployed: f.deployed, format: (x) => `${fmt(x, 18, 8)} ETH` });
      const via = line.charged && f.charger ? buildCanonicalWithdrawEthViaOmega(chainId, f.charger, { l1Recipient: getAddress(watch), amount: raw, maxFeeBps: f.bps, deadline: feeDeadline() }) : null;
      const data = (via ? via.data : encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'withdrawEth', args: [getAddress(watch)] })) as Hex;
      const target = via ? getAddress(via.to) : getAddress(ARBSYS_ADDRESS);
      const r = await send<{ job: Job }>('jobs.create', {
        kind: 'bridge',
        idempotencyKey: newId('bridge_x'),
        material: { chainId, destinationChainId: d.l1ChainId, from: getAddress(watch), to: target, recipient: getAddress(watch), assetId: `${chainId}:native`, amountRaw: raw.toString(), valueRaw: raw.toString(), calldataHash: keccak256(data), providerId: 'canonical' },
        tx: { to: target, data, value: raw.toString(), chainId },
        summary: `Move ${fmt(raw, 18)} ETH to ${cname(d.l1ChainId)} (official bridge)`,
        display: { amount: `${fmt(raw, 18, 8)} ETH`, balanceChange: `−${fmt(raw, 18, 8)} ETH on ${getReadableChain(chainId)?.name}`, permissions: 'None requested', feeProvider: '0 (official bridge)', feeNetwork: `${getReadableChain(chainId)?.name} network fee now, set by your wallet; a ${cname(d.l1ChainId)} fee later to claim`, feeOmega: line.text, slippage: 'Not applicable', minReceived: `${fmt(line.net, 18, 8)} ETH on ${cname(d.l1ChainId)} after the safety waiting period (${periodText(d)}) and a claim`, route: via ? `Official bridge through the Omega official-bridge contract ${target} (takes the Omega fee, then ArbSys.withdrawEth to you)` : 'Official bridge (canonical Arbitrum Orbit withdrawal) · ArbSys.withdrawEth' },
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  if (!d) {
    return (
      <div className="x-screen">
        <ScreenHeader title="Bridge" kicker={<Maturity level="design" detail="not on this network" />} />
        <Note tone="signal">There is no checked official bridge for this network (chain {chainId}), so bridging is not available here.</Note>
      </div>
    );
  }
  return (
    <div className="x-screen">
      <ScreenHeader title="Bridge" kicker={<Maturity feature="public-bridge" detail="official bridge" />} />
      {s.profile.demo ? <DemoBand /> : null}
      <p className="x-lede">Move ETH between {cname(d.l1ChainId)} and {cname(d.l2ChainId)}. The official bridge is slow but has no middleman. Faster options use a middleman who pays you first, for a fee.</p>
      <RuledList dense>
        <Row label="Official bridge" value={`${cname(d.l1ChainId)} ↔ ${cname(d.l2ChainId)}, no middleman`} data={false} />
        <Row label={`Into ${cname(d.l2ChainId)}`} value={`About 10 minutes. You sign on ${cname(d.l1ChainId)}.`} data={false} />
        <Row label={`Out to ${cname(d.l1ChainId)}`} value={`A safety waiting period of ${periodText(d)}, then you claim it on ${cname(d.l1ChainId)}`} data={false} />
        <Row label="Faster options" value={d.l2ChainId === 4663 ? 'Across and Relay (a middleman pays you first, for a fee). Compare them below.' : <Stamp kind="blocked" size="sm" detail="main network only" />} data={false} />
      </RuledList>
      {d.l2ChainId === 4663 ? <BridgeRoutes watch={watch} demo={s.profile.demo} challengeSeconds={confirmPeriodSeconds(d)} handoffAvailable={s.handoffAvailable} /> : null}
      <Section title={`Move ETH to ${cname(d.l1ChainId)} (official bridge)`}>
        {!watch ? needWatch() : <AmountInput value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); }} decimals={18} symbol="ETH" symbolIcon={<TokenMark chainId={d.l2ChainId} address="native" symbol="ETH" name="Ether" size={22} />} isNativeGasAsset />}
        {err ? <Note tone="signal">{err}</Note> : null}
        <div className="x-actions">
          <Button variant="ink" arrow disabled={!watch || !raw || s.profile.demo} onClick={() => void prepare()}>
            Review withdrawal
          </Button>
        </div>
      </Section>
      <DepositEthForm d={d} watch={watch} demo={s.profile.demo} />
      <TrackWithdrawal d={d} watch={watch} demo={s.profile.demo} />
      <TrackDeposit d={d} watch={watch} demo={s.profile.demo} />
      <Section title="Your bridge transfers">
        {bridges.length === 0 ? (
          <p className="x-empty">Nothing on the way.</p>
        ) : (
          <ul className="x-jobs">
            {bridges.map((b) => (
              <li key={b.job.id}>
                <button type="button" className="x-jobrow" onClick={() => nav.go({ name: 'job', param: b.job.id })}>
                  <span>{b.summary}</span>
                  <span className="x-micro" title={b.job.state}>{stateWord(b.job.state)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <BridgeRecovery />
    </div>
  );
}

function DepositEthForm({ d, watch, demo }: { d: CanonicalBridgeDeployment; watch: string | undefined; demo: boolean }) {
  const nav = useNav();
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [acct] = useLive(watch ? `l1acct:${d.l1ChainId}:${watch}` : null, async () => {
    const c = rc(d.l1ChainId);
    const [wei, hasCode] = await Promise.all([c.client.getBalance({ address: getAddress(watch!) }), parentAccountHasCode(c, getAddress(watch!))]);
    return { wei, hasCode, provider: c.provider };
  });
  const prepare = async () => {
    if (!watch || !raw) return;
    setErr(null);
    if (acct.status !== 'ok') return setErr(`We couldn't load your ${cname(d.l1ChainId)} account yet.`);
    if (acct.data.hasCode) return setErr(`This address is a smart account on ${cname(d.l1ChainId)}. The money could arrive at a different address that you may not control, so Omega won't prepare it. (Details: the address has code or an EIP-7702 delegation; depositEth would credit an aliased address.)`);
    try {
      // Omega fee (BRIDGE_OFFICIAL) on Ethereum: through OmegaL1BridgeFeeWrapper once deployed and the Ethereum fee table is live.
      const f = await resolveOmegaFee(rc(d.l1ChainId), 'BRIDGE_OFFICIAL');
      const line = omegaFeeLine({ product: 'BRIDGE_OFFICIAL', amount: raw, bps: f.bps, deployed: f.deployed, format: (x) => `${fmt(x, 18, 8)} ETH` });
      const via = line.charged && f.charger ? buildL1DepositEthViaOmega(f.charger, { l2Recipient: getAddress(watch), amount: raw, gas: await quoteEthRetryableGas(rc(d.l1ChainId), rc(d.l2ChainId), d.l1.inbox), maxFeeBps: f.bps, deadline: feeDeadline() }) : null;
      const call: BuiltCall = via ? { chainId: d.l1ChainId, to: via.to, data: via.data, value: via.value } : buildDepositEth(d.l2ChainId, raw);
      const job = await bridgeJob({
        kind: 'bridge', from: watch, call, amount: raw, assetChain: d.l1ChainId, destinationChainId: d.l2ChainId, recipient: watch,
        summary: `Bring ${fmt(raw, 18)} ETH to ${cname(d.l2ChainId)} (official bridge)`,
        display: { amount: `${fmt(raw, 18, 8)} ETH`, balanceChange: `−${fmt(call.value, 18, 8)} ETH on ${cname(d.l1ChainId)}; +${fmt(line.net, 18, 8)} ETH on ${cname(d.l2ChainId)} in about 10 minutes`, permissions: 'None requested', feeProvider: via ? `Up to ${fmt(call.value - raw, 18, 8)} ETH bridge gas (unused part refunded on arrival)` : '0 (official bridge)', feeNetwork: `${cname(d.l1ChainId)} network fee, set by your wallet`, feeOmega: line.text, slippage: 'Not applicable', minReceived: `${fmt(line.net, 18, 8)} ETH, to the same address`, route: via ? `Official bridge through the Omega official-bridge contract ${getAddress(via.to)} on ${cname(d.l1ChainId)}` : `Official bridge deposit · Inbox.depositEth on ${cname(d.l1ChainId)}` },
      });
      nav.go({ name: 'job', param: job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Section title={`Bring ETH from ${cname(d.l1ChainId)}`}>
      {!watch ? needWatch() : (
        <>
          <AmountInput value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); }} decimals={18} symbol="ETH" symbolIcon={<TokenMark chainId={d.l1ChainId} address="native" symbol="ETH" name="Ether" size={22} />} isNativeGasAsset {...(acct.status === 'ok' ? { balance: acct.data.wei } : {})} />
          <p className="x-fine">Balance on {cname(d.l1ChainId)}: {acct.status === 'ok' ? `${fmt(acct.data.wei, 18, 8)} ETH · ${acct.data.provider}` : acct.status === 'error' ? 'unavailable' : 'loading…'}. It arrives at the same address on {cname(d.l2ChainId)}. To bring other tokens, use the Omega website.</p>
        </>
      )}
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-actions">
        <Button variant="outline" arrow disabled={!watch || !raw || demo} onClick={() => void prepare()}>
          Review deposit
        </Button>
      </div>
    </Section>
  );
}

function TrackWithdrawal({ d, watch, demo }: { d: CanonicalBridgeDeployment; watch: string | undefined; demo: boolean }) {
  const nav = useNav();
  const [hash, setHash] = useState('');
  const [active, setActive] = useState<`0x${string}` | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, refetch] = useLive<WithdrawalClaimObservation>(active ? `wclaim:${d.l2ChainId}:${active}` : null, () => observeWithdrawalClaim(rc(d.l1ChainId), rc(d.l2ChainId), d.l2ChainId, active!), 60_000);
  const claim = async (call: BuiltCall, dest: string, value: bigint) => {
    if (!watch) return setErr('Add your address first: it pays the network fee to claim. (Anyone can claim; the money always goes to the receiver.)');
    setErr(null);
    try {
      const job = await bridgeJob({ kind: 'bridge_claim', from: watch, call, amount: value, assetChain: d.l1ChainId, recipient: dest, summary: `Claim ${fmt(value, 18)} ETH on ${cname(d.l1ChainId)}`, display: { amount: `${fmt(value, 18, 8)} ETH`, balanceChange: `+${fmt(value, 18, 8)} ETH to ${dest.slice(0, 8)}… on ${cname(d.l1ChainId)}`, permissions: 'None requested', feeProvider: '0 (official bridge)', feeNetwork: `${cname(d.l1ChainId)} network fee, set by your wallet`, feeOmega: 'None (collecting has no Omega fee)', slippage: 'Not applicable', minReceived: `${fmt(value, 18, 8)} ETH`, route: 'Outbox.executeTransaction with a proof from NodeInterface.constructOutboxProof' } });
      nav.go({ name: 'job', param: job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Section title={`Check or claim a move to ${cname(d.l1ChainId)}`}>
      <Field label={`Transaction ID of the move (on ${cname(d.l2ChainId)})`} error={hash && !/^0x[0-9a-fA-F]{64}$/.test(hash.trim()) ? 'Should be 0x followed by 64 letters and numbers' : undefined}>
        {(p) => <input {...p} className="om-input om-data" value={hash} onChange={(e) => setHash(e.target.value)} spellCheck={false} placeholder="0x" />}
      </Field>
      <div className="x-actions">
        <Button variant="outline" size="sm" disabled={!/^0x[0-9a-fA-F]{64}$/.test(hash.trim())} onClick={() => (setActive(hash.trim().toLowerCase() as `0x${string}`), refetch())}>
          Check
        </Button>
      </div>
      {q.status === 'loading' ? <p className="x-fine">Checking {cname(d.l2ChainId)} and {cname(d.l1ChainId)}…</p> : null}
      {q.status === 'error' ? <Note tone="signal">{q.error}</Note> : null}
      {q.status === 'ok'
        ? q.data.states.map((st, i) => (
            <Receipt key={i} title={`Move to ${cname(d.l1ChainId)} · ${active!.slice(0, 10)}…`} pending={st.kind !== 'claimed'} stamp={<Stamp kind={st.kind === 'claimed' ? 'final' : st.kind === 'claimable' || st.kind === 'waiting' || st.kind === 'pending' ? 'pending' : 'unknown'} size="sm" detail={CLAIM_WORD[st.kind] ?? st.kind.replace('_', ' ')} />}>
              <RuledList dense>
                {q.data.viaOmega ? (
                  <>
                    <Row label="You sent" value={omegaWithdrawAmount(q.data.viaOmega.grossAmount, q.data.viaOmega.l1Token)} />
                    <Row label="Omega fee" value={omegaWithdrawAmount(q.data.viaOmega.omegaFee, q.data.viaOmega.l1Token)} />
                    <Row label={`Crosses to ${cname(d.l1ChainId)}`} value={omegaWithdrawAmount(q.data.viaOmega.bridgedAmount, q.data.viaOmega.l1Token)} className="om-row--strong" />
                  </>
                ) : 'message' in st ? (
                  <Row label="Amount" value={`${fmt(st.message.callvalue, 18, 8)} ETH`} />
                ) : null}
                {'message' in st ? <Row label="To" value={<Address address={st.message.destination} copy={false} />} /> : null}
                {st.kind === 'waiting' ? <Row label="Can claim from" value={st.etaSeconds > 0 ? `≈ ${new Date(q.data.observedAt + st.etaSeconds * 1000).toLocaleString()} (estimate)` : 'after the next network check'} data={false} /> : null}
                <Row label="Data from" value={`${q.data.providers.l2} + ${q.data.providers.l1}`} data={false} />
              </RuledList>
              {st.kind === 'claimable' ? (
                <div className="x-actions">
                  <Button variant="ink" arrow disabled={demo} onClick={() => void claim(st.call, st.message.destination, st.message.callvalue)}>
                    Review claim
                  </Button>
                  <p className="x-fine">We built the claim and checked it. You sign it on {cname(d.l1ChainId)} with your Omega wallet here, or with your own wallet on the Omega website.</p>
                </div>
              ) : null}
              {st.kind === 'claimed' ? <p className="x-fine">Already claimed.</p> : null}
              {st.kind === 'not_found' || st.kind === 'no_withdrawal' || st.kind === 'reverted' ? <p className="x-fine">Nothing to claim for this transaction ({CLAIM_WORD[st.kind]}).</p> : null}
            </Receipt>
          ))
        : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </Section>
  );
}

function TrackDeposit({ d, watch, demo }: { d: CanonicalBridgeDeployment; watch: string | undefined; demo: boolean }) {
  const nav = useNav();
  const [hash, setHash] = useState('');
  const [active, setActive] = useState<`0x${string}` | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, refetch] = useLive<DepositObservation>(active ? `dep:${d.l2ChainId}:${active}` : null, () => observeDeposit(rc(d.l1ChainId), rc(d.l2ChainId), d.l2ChainId, active!), 60_000);
  const redeem = async (call: BuiltCall, ticket: string) => {
    if (!watch) return setErr('Add your address first: it pays the network fee for the delivery.');
    setErr(null);
    try {
      const job = await bridgeJob({ kind: 'bridge_redeem', from: watch, call, amount: 0n, assetChain: d.l2ChainId, summary: `Deliver a stuck deposit (ticket ${ticket.slice(0, 10)}…)`, display: { amount: 'No extra money; delivers the deposit that is waiting', balanceChange: 'Delivers the deposit held in the ticket', permissions: 'None requested', feeProvider: '0', feeNetwork: `${cname(d.l2ChainId)} network fee, set by your wallet`, feeOmega: 'None (redeeming has no Omega fee)', slippage: 'Not applicable', minReceived: 'Not applicable', route: 'ArbRetryableTx.redeem(ticketId)' } });
      nav.go({ name: 'job', param: job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Section title={`Check money coming from ${cname(d.l1ChainId)}`}>
      <Field label={`Transaction ID of the deposit (on ${cname(d.l1ChainId)})`} error={hash && !/^0x[0-9a-fA-F]{64}$/.test(hash.trim()) ? 'Should be 0x followed by 64 letters and numbers' : undefined}>
        {(p) => <input {...p} className="om-input om-data" value={hash} onChange={(e) => setHash(e.target.value)} spellCheck={false} placeholder="0x" />}
      </Field>
      <div className="x-actions">
        <Button variant="outline" size="sm" disabled={!/^0x[0-9a-fA-F]{64}$/.test(hash.trim())} onClick={() => (setActive(hash.trim().toLowerCase() as `0x${string}`), refetch())}>
          Check
        </Button>
      </div>
      {q.status === 'loading' ? <p className="x-fine">Checking {cname(d.l1ChainId)} and {cname(d.l2ChainId)}…</p> : null}
      {q.status === 'error' ? <Note tone="signal">{q.error}</Note> : null}
      {q.status === 'ok' ? (
        <Receipt title={`Deposit · ${active!.slice(0, 10)}…`} pending stamp={<Stamp kind={q.data.status === 'ok' ? 'pending' : 'unknown'} size="sm" detail={q.data.status.replace(/_/g, ' ')} />}>
          <RuledList dense>
            {q.data.items.map((it) =>
              it.kind === 'eth' ? (
                <Row key={`e${it.message.messageNumber}`} label={`ETH ${fmt(it.value, 18, 8)}`} value={it.credited === true ? 'Arrived' : it.credited === false ? `Failed on ${cname(d.l2ChainId)}` : 'Not arrived yet (usually about 10 minutes)'} data={false} />
              ) : (
                <Row key={`r${it.message.messageNumber}`} label="Delivery ticket" value={it.state.replace(/_/g, ' ')} hint="Technical name: retryable ticket" data={false} />
              ),
            )}
            <Row label="Data from" value={`${q.data.providers.l1} + ${q.data.providers.l2}`} data={false} />
          </RuledList>
          {q.data.items.map((it) =>
            it.kind === 'retryable' && it.state === 'redeem_needed' && it.redeemCall ? (
              <div key={`b${it.message.messageNumber}`} className="x-actions">
                <Button variant="ink" arrow disabled={demo} onClick={() => void redeem(it.redeemCall!, it.ticketId)}>
                  Review delivery
                </Button>
                <p className="x-fine">Automatic delivery didn't work. You can deliver it yourself before {it.timeout ? new Date(Number(it.timeout) * 1000).toLocaleString() : 'the ticket expires'}.</p>
              </div>
            ) : null,
          )}
        </Receipt>
      ) : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </Section>
  );
}

function BridgeRecovery({ job }: { job?: Job }) {
  return (
    <Section title="If a transfer looks stuck">
      <ol className="x-steps">
        <li>Open the transaction on the block explorer{job?.txHash ? ` (${job.txHash.slice(0, 10)}…)` : ''} and check that it went through.</li>
        <li>Money moving to Ethereum has a safety waiting period (the challenge period). When it is over, paste the transaction ID under “Check or claim”, and Omega prepares the claim.</li>
        <li>Money coming in usually arrives in about 10 minutes. If automatic delivery fails, “Check money coming from Ethereum” lets you deliver it yourself while the ticket is valid (7 days).</li>
        <li>Your transfer stays listed here, even after a browser restart. It is never re-sent automatically.</li>
      </ol>
    </Section>
  );
}
