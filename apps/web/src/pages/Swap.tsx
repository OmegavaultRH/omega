import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AmountInput, Button, ErrorState, Receipt, Row, RuledList, parseAmountInput, type AmountParse, type MaterialChange } from '@omega/design';
import { explorerTxUrl, formatOpensAt, txErrorText, readErc20Allowance, readUniversalVenueStatus, shortAddress, twapRowText, twapWarningText, UNISWAP_V3_DEPLOYMENTS, UNIVERSAL_LEG_KIND, type TwapCheck, type UniversalVenueStatus } from '@omega/chain';
import { assetId, formatUnits, type Asset, type Quote } from '@omega/domain';
import { checkTokenRisk, type TokenRiskReport } from '@omega/security';
import { DEFAULT_GAS_RESERVE } from '../flows/amountInput.ts';
import { PageHeader, FeatureStamp, StateWord, Note, ExtLink, errorParams, useRecovery, DEV_ONLY_ACTIONS } from '../app/ui.tsx';
import { useView, useNow, useJobs } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { useWalletHoldings } from '../data/hooks.ts';
import { tokensFor, tokenById } from '../flows/tokens.ts';
import { fetchSwapQuote, impactLevel, pairProblem, PAIR_PROBLEM_TEXT, planSwap, quoteClock, quoteKey, slippageWarning, twapGate, SLIPPAGE_PRESETS_BPS, MAX_SLIPPAGE_BPS, gasCheck, type SwapQuote, type SwapStep } from '../flows/swap.ts';
import { openReview, refreshReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { AutoSend } from '../components/AutoSend.tsx';
import { WalletCta } from '../components/OmegaWallet.tsx';
import { AnyTokenField } from '../components/AnyTokenField.tsx';
import { TokenRiskSummary } from '../components/TokenRiskSummary.tsx';
import { BASE, capabilityCell, cellUsable } from '@omega/domain';
import { BUILD, VIEW_NETWORK, isRemoteView, nextViewsFor, viewOfChain, type NetworkView } from '../flows/multichain.ts';
import { NetworkSwitch, NotOnNetwork, multichainOffered, useNetworkView } from '../components/Networks.tsx';
import { ANY_CHAIN, ANY_TOKEN_TEXT, anyQuoteKey, fetchAnyTokenQuote, fetchPastedToken, needsRiskCheck, omegaOpensText, parseSwapLink, planDirectSwap, planOmegaSwap, riskGate, universalAdapter, unwrapStep, usesAnyTokenRoute, wethReceived, type AnyTokenMode, type AnyTokenQuote, type RiskSideState } from '../flows/anyToken.ts';
import { useDebounced } from '../lib/useDebounced.ts';
import { SwapCompare } from '../components/SwapCompare.tsx';
import { TokenPair, type TokenLike } from '../components/TokenPicture.tsx';

const like = (a: Asset): TokenLike => ({ chainId: a.chainId, address: String(a.address), symbol: a.symbol, name: a.name });

const f = (raw: bigint, d: number, max = 6) => formatUnits(raw, d, { fixedDecimals: Math.min(d, max) });
/** Prices refresh by themselves this often while the page is open (a quote lives 60 s; it is never shown stale). */
const QUOTE_REFRESH_MS = 10_000;

type Mode = AnyTokenMode | 'single';
interface Plan {
  steps: SwapStep[];
  jobIds: string[];
  Q: Quote;
  mode: Mode;
  omegaFeeText?: string;
  twap?: TwapCheck;
  /** "You get at least" the user last looked at; a re-quote below it needs "I reviewed the changes". */
  seenMin: bigint;
  changes: MaterialChange[];
  /** ETH out through the Omega swap contract: unwrap the WETH it delivered after the swap. */
  unwrapAfter: boolean;
  /** Quote id the current swap step was built from. */
  builtFrom: string;
}

/** Pair asset ids that are both pre-submission: safe to drop when the review is abandoned. */
const dropUnsent = (ids: readonly string[]) => {
  for (const id of ids) {
    const j = jobs().get(id);
    if (j && ['draft', 'validating', 'quoted', 'simulated', 'review'].includes(j.job.state)) {
      try {
        jobs().remove(id);
      } catch {
        /* already moved on */
      }
    }
  }
};

/**
 * Swap: Robinhood Chain or, where this build offers it AND Omega's swap contract is deployed there, Base; and each next
 * network (Arbitrum One, OP Mainnet, Ethereum) whose swap cell is usable in this build (its swap router is in its
 * deployments file).
 */
export default function Swap() {
  const saved = useNetworkView();
  const views: NetworkView[] = ['robinhood', 'base', ...nextViewsFor('swap').filter((x) => !!universalAdapter(VIEW_NETWORK[x].chainId))];
  // Deep links (extension, phone app) are for Robinhood Chain: they always open there.
  const [pick, setPick] = useState<NetworkView>(() => (views.includes(saved) && saved !== 'robinhood' && !hasSwapLink() ? saved : 'robinhood'));
  if (!multichainOffered()) return <ChainSwap chainId={ANY_CHAIN} />;
  const net = isRemoteView(pick) && pick !== 'base' ? VIEW_NETWORK[pick] : null;
  return (
    <>
      <div className="w-page">
        <NetworkSwitch views={views} value={pick} onChange={(x) => setPick(views.includes(x) ? x : 'robinhood')} label="Network to swap on" />
      </div>
      {pick === 'base' && baseSwapOpen() ? (
        <ChainSwap chainId={BASE.chainId} key="base" />
      ) : pick === 'base' ? (
        <div className="w-page">
          <PageHeader kicker="Move · Base" title="Swap" />
          {baseSwapUsable() ? (
            <div className="w-stack" data-testid="swap-base-closed">
              <Note k="Not open on Base yet" tone="warn">
                {ANY_TOKEN_TEXT.baseNotDeployed}
              </Note>
            </div>
          ) : (
            <NotOnNetwork network={BASE} op="swap" />
          )}
        </div>
      ) : net ? (
        <ChainSwap chainId={net.chainId} key={pick} />
      ) : (
        <ChainSwap chainId={ANY_CHAIN} key="robinhood" />
      )}
    </>
  );
}

const hasSwapLink = () => {
  const l = parseSwapLink(window.location.search);
  return !!(l.tokenIn || l.tokenOut);
};

/** Base swaps are offered when the capability cell is usable in this build. */
const baseSwapUsable = () => cellUsable(capabilityCell('web', BASE, 'swap'), BUILD);
/** ...and run only through Omega's swap contract, so the page opens only once it is in the Base deployments file. */
const baseSwapOpen = () => baseSwapUsable() && !!universalAdapter(BASE.chainId);

/** The default pair of a network: ETH → its stablecoin (USDG on Robinhood Chain, USDC on Base). */
function defaultPair(chainId: number): { inId: string; outId: string } {
  const list = tokensFor(chainId);
  const stable = list.find((t) => t.symbol === (chainId === ANY_CHAIN ? 'USDG' : 'USDC'));
  return { inId: list[0]?.symbol === 'ETH' ? `${chainId}:native` : '', outId: stable ? `${chainId}:${String(stable.address).toLowerCase()}` : '' };
}

/** Swap on one network. On Base every route goes through the Omega swap contract (no direct Uniswap route). */
function ChainSwap({ chainId: CHAIN }: { chainId: number }) {
  const v = useView();
  const now = useNow(1000);
  const allJobs = useJobs();
  const registry = tokensFor(CHAIN);
  const onHome = CHAIN === ANY_CHAIN;
  const chainName = onHome ? 'Robinhood Chain' : CHAIN === BASE.chainId ? BASE.name : (viewOfChain(CHAIN) ? VIEW_NETWORK[viewOfChain(CHAIN)!].name : `Chain ${CHAIN}`);
  const [inId, setIn] = useState(() => defaultPair(CHAIN).inId);
  const [outId, setOut] = useState(() => defaultPair(CHAIN).outId);
  // Tokens picked by address or from discovery join the page's list (the registry stays first and unchanged).
  const [extra, setExtra] = useState<Asset[]>([]);
  const allTokens = useMemo(() => [...registry, ...extra], [extra, registry]);
  const addToken = (a: Asset) => setExtra((prev) => (registry.some((t) => assetId(t) === assetId(a)) || prev.some((t) => assetId(t) === assetId(a)) ? prev : [...prev, a]));
  const tIn = tokenById(inId, allTokens) as Asset | undefined;
  const tOut = tokenById(outId, allTokens) as Asset | undefined;
  const [acks, setAcks] = useState<ReadonlySet<string>>(new Set());
  const [twapAck, setTwapAck] = useState(false);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [slip, setSlip] = useState(50);
  const [customSlip, setCustomSlip] = useState('');
  const [slipOpen, setSlipOpen] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const reviewRef = useRef<HTMLElement>(null);

  const holdings = useWalletHoldings(CHAIN, v.account);
  const bal = (a: Asset) => holdings.data?.find((h) => h.assetId === (a.address === 'native' ? `${CHAIN}:native` : `${CHAIN}:${a.address.toLowerCase()}`))?.raw;
  const nativeBal = holdings.data?.find((h) => h.assetId === `${CHAIN}:native`)?.raw;
  const problem = tIn && tOut ? pairProblem(tIn, tOut, CHAIN) : null;
  // Once the Omega swap contract is OPEN (deployed AND its Uniswap v3 venue switched on after the 2-day timelock, read
  // live), every pair goes through it (route search + Omega fee), registry pairs too. Before that, registry pairs keep
  // the direct Uniswap quote.
  const adapterAddr = universalAdapter(CHAIN);
  const venue = useQuery<UniversalVenueStatus>(adapterAddr ? `omega-adapter-open:${CHAIN}:${adapterAddr}` : null, async () => {
    const rc = readClient(CHAIN);
    return { data: await readUniversalVenueStatus(rc, adapterAddr!, UNISWAP_V3_DEPLOYMENTS[CHAIN]!.swapRouter02, UNIVERSAL_LEG_KIND.v3), source: rc.provider };
  }, { maxAgeMs: 60_000, timeoutMs: 10_000 });
  const adapterOpen = !!venue.data?.enabled;
  // Until the venue is switched on, re-read it every 30 s: Omega routes appear by themselves once it is on (no redeploy).
  const venueRefetch = venue.refetch;
  useEffect(() => {
    if (!adapterAddr || adapterOpen) return;
    const id = setInterval(() => venueRefetch(), 30_000);
    return () => clearInterval(id);
  }, [adapterAddr, adapterOpen, venueRefetch]);
  // Quote only once we know which way a swap runs (a failed read counts as "not open": direct Uniswap, no Omega fee).
  const venueKnown = !adapterAddr || venue.data !== undefined || venue.status === 'error';
  // Off Robinhood Chain (Base) there is no direct Uniswap route: every pair goes through the Omega swap contract.
  const anyMode = !!tIn && !!tOut && (usesAnyTokenRoute(tIn, tOut) || adapterOpen || !onHome);
  // A balance problem still gets a price (the button says what is wrong); only unreadable amounts do not.
  const amountOk = parsed.raw !== null && parsed.raw > 0n && (parsed.error === null || parsed.error === 'exceeds_balance' || parsed.error === 'insufficient_gas');
  const amount = useDebounced(amountOk ? parsed.raw : null, 300);
  const recipient = v.accountSource === 'wallet' ? v.account : null;
  const ready = venueKnown && !!tIn && !!tOut && !problem && !!amount && slippageWarning(slip) !== 'invalid';
  const qOpts = { maxAgeMs: 8_000, refetchMs: QUOTE_REFRESH_MS, slowMs: 4_000 };
  const key = ready && !anyMode ? quoteKey({ tokenIn: tIn!, tokenOut: tOut!, amountIn: amount!, recipient, slippageBps: slip }) : null;
  const quote = useQuery<SwapQuote>(key, () => fetchSwapQuote(readClient(CHAIN), { tokenIn: tIn!, tokenOut: tOut!, amountIn: amount!, recipient, slippageBps: slip }), { ...qOpts, timeoutMs: 15_000 });
  const anyKey = ready && anyMode ? anyQuoteKey({ tokenIn: tIn!, tokenOut: tOut!, amountIn: amount!, recipient, slippageBps: slip }) : null;
  const anyQuote = useQuery<AnyTokenQuote>(anyKey, () => fetchAnyTokenQuote(readClient(CHAIN), { tokenIn: tIn!, tokenOut: tOut!, amountIn: amount!, recipient, slippageBps: slip }), { ...qOpts, timeoutMs: 30_000, slowMs: 6_000 });
  const q = quote.data;
  const aq = anyMode ? anyQuote.data : undefined;
  const active_ = anyMode ? anyQuote : quote;
  const shownQuote: Quote | undefined = anyMode ? aq?.quote : q?.quote;
  const clock = shownQuote ? quoteClock(shownQuote, now) : null;
  const recovery = useRecovery(active_.refetch);

  // Token check for every side that is not ETH, WETH or USDG (shown before review).
  const riskIn = useRiskReport(CHAIN, tIn && needsRiskCheck(tIn) ? tIn : undefined);
  const riskOut = useRiskReport(CHAIN, tOut && needsRiskCheck(tOut) ? tOut : undefined);
  const sides: RiskSideState[] = [riskIn.side, riskOut.side].filter((x): x is RiskSideState => !!x);
  const gate = riskGate(sides, acks);

  // Average-price check (round 4): the pool price versus its 30-minute average, read with every quote.
  const twap: TwapCheck | undefined = anyMode ? aq?.twap : q?.twap;
  const tGate = twapGate(twap, twapAck);

  // A different pair, amount or price move starts over: drop the review jobs that were never sent.
  const planRef = useRef(plan);
  planRef.current = plan;
  useEffect(() => {
    if (planRef.current) dropUnsent(planRef.current.jobIds);
    setPlan(null);
    setPlanError(null);
    setTwapAck(false);
  }, [key, anyKey]);

  // Deep link from the extension or mobile app: /swap?in=<address|ETH>&out=<address|ETH>&amount=<decimal>. Read once.
  useEffect(() => {
    const link = parseSwapLink(window.location.search);
    if (!onHome || (!link.tokenIn && !link.tokenOut)) return;
    let cancelled = false;
    const resolve = async (a: `0x${string}` | 'native'): Promise<Asset | null> => {
      if (a === 'native') return registry[0]!;
      const reg = registry.find((t) => t.address === a);
      if (reg) return reg;
      try {
        return (await fetchPastedToken(readClient(CHAIN), a)).data.asset;
      } catch (e) {
        if (!cancelled) setLinkNote(`${shortAddress(a)}: ${(e as Error).message}`);
        return null;
      }
    };
    void (async () => {
      const [i, o] = await Promise.all([link.tokenIn ? resolve(link.tokenIn) : null, link.tokenOut ? resolve(link.tokenOut) : null]);
      if (cancelled) return;
      if (i) (addToken(i), setIn(assetId(i)));
      if (o) {
        addToken(o);
        setOut(assetId(o));
        // `?out=ETH` alone: ETH was the default input, so the sides swap (USDG → ETH).
        if (!i && assetId(o) === inId) setIn(outId);
      }
      // The token that ends up paying: the link's input, or (for `?out=ETH` alone) the old output after the sides swap.
      const payWith = i ?? (o && assetId(o) === inId ? tOut : tIn);
      if (link.amount && payWith) {
        setText(link.amount);
        setParsed(parseAmountInput(link.amount, payWith.decimals));
      }
      if (i || o) setLinkNote((n) => n ?? 'Opened from a link. Check both tokens and the amount.');
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const networkFee = shownQuote?.fees.find((x) => x.kind === 'network')?.amount ?? 0n;
  const gas = shownQuote && nativeBal !== undefined ? gasCheck(nativeBal, networkFee as bigint, tIn?.address === 'native' ? (amount ?? 0n) : 0n) : null;

  /** Build the swap step (and approval if needed) from a quote. */
  const buildSteps = async (useAny: AnyTokenQuote | undefined, useQ: SwapQuote | undefined): Promise<{ steps: SwapStep[]; unwrapAfter: boolean }> => {
    const omega = anyMode && useAny?.mode === 'omega';
    const spender = omega ? useAny!.adapter! : UNISWAP_V3_DEPLOYMENTS[CHAIN]!.swapRouter02;
    const allowance = tIn!.address === 'native' ? undefined : (await readErc20Allowance(readClient(CHAIN), tIn!.address as `0x${string}`, recipient!, spender)).raw;
    if (omega) {
      const p = planOmegaSwap(useAny!, recipient!, allowance, Date.now());
      return { steps: p.steps, unwrapAfter: p.unwrapAfter };
    }
    return { steps: anyMode ? planDirectSwap(useAny!, recipient!, allowance, Date.now()).steps : planSwap(useQ!, recipient!, allowance, Date.now()).steps, unwrapAfter: false };
  };

  const seedFor = (st: SwapStep, Q: Quote, block: bigint) => ({
    kind: st.id === 'approve' ? ('approve' as const) : ('swap' as const),
    material: st.material,
    meta: { title: st.title, route: '/swap', summary: `${f(Q.amountIn as bigint, tIn!.decimals)} ${tIn!.symbol} → min ${f(Q.minimumReceived as bigint, tOut!.decimals)} ${tOut!.symbol}`, environment: v.env, tokens: [tIn!, tOut!].map((t) => ({ chainId: t.chainId, address: String(t.address).toLowerCase(), symbol: t.symbol.slice(0, 32) })) },
    quote: { quoteId: Q.quoteId, expiresAt: Q.expiresAt, providerId: Q.providerId },
    simulatedAtBlock: block,
  });

  const startReview = async () => {
    if (!tIn || !tOut || !recipient) return;
    const Q = anyMode ? aq?.quote : q?.quote;
    const block = anyMode ? aq?.blockNumber : q?.blockNumber;
    if (!Q || block === undefined) return;
    setPlanError(null);
    try {
      if (anyMode && !gate.allowed) throw new Error(gate.reason ?? ANY_TOKEN_TEXT.riskNotDone);
      if (!tGate.allowed) throw new Error(tGate.reason ?? 'Confirm the price warning first.');
      const { steps, unwrapAfter } = await buildSteps(aq, q);
      const ids = steps.map((st) => openReview(jobs(), seedFor(st, Q, block)).job.id);
      setPlan({ steps, jobIds: ids, Q, mode: anyMode ? aq!.mode : 'single', ...(aq?.omegaFee ? { omegaFeeText: aq.omegaFee.text } : {}), ...(twap ? { twap } : {}), seenMin: Q.minimumReceived as bigint, changes: [], unwrapAfter, builtFrom: Q.quoteId });
      setActive(0);
      // Phones: the review is below the form. Bring it up and put focus on it.
      requestAnimationFrame(() => {
        const el = reviewRef.current;
        if (!el) return;
        if (el.getBoundingClientRect().top > window.innerHeight * 0.6) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.focus({ preventScroll: true });
      });
    } catch (e) {
      setPlanError(txErrorText(e).message);
    }
  };

  const closeReview = () => {
    if (plan) dropUnsent(plan.jobIds);
    setPlan(null);
    setActive(0);
  };

  // While the review is open and the wallet has not been asked yet, every background price refresh rebuilds the swap
  // step from the new quote (same job, back in review). Never on an expired quote, never under an open wallet request.
  // If what you get falls below the minimum you saw, the review asks you to look again before you can approve.
  const stepJob = plan ? allJobs.find((j) => j.job.id === plan.jobIds[active]) : undefined;
  const latestQ = anyMode ? aq?.quote : q?.quote;
  const latestBlock = anyMode ? aq?.blockNumber : q?.blockNumber;
  useEffect(() => {
    if (!plan || !latestQ || latestBlock === undefined || !recipient) return;
    const st = plan.steps[active];
    if (!st || st.id !== 'swap' || plan.builtFrom === latestQ.quoteId) return;
    if (stepJob?.job.state !== 'review') return;
    if (anyMode && (aq?.mode !== plan.mode)) return;
    let cancelled = false;
    void (async () => {
      try {
        const { steps } = await buildSteps(aq, q);
        const swap = steps.find((s) => s.id === 'swap');
        if (!swap || cancelled) return;
        if (!refreshReview(jobs(), plan.jobIds[active]!, seedFor(swap, latestQ, latestBlock))) return;
        const newMin = latestQ.minimumReceived as bigint;
        const worse = (latestQ.expectedAmountOut as bigint) < plan.seenMin;
        setPlan((p) =>
          p && p.jobIds[active] === plan.jobIds[active]
            ? {
                ...p,
                steps: p.steps.map((s, i) => (i === active ? swap : s)),
                Q: latestQ,
                builtFrom: latestQ.quoteId,
                ...(aq?.omegaFee ? { omegaFeeText: aq.omegaFee.text } : {}),
                ...(twap ? { twap } : {}),
                changes: worse ? [{ field: 'You get at least', from: `${f(p.seenMin, tOut!.decimals, 8)} ${tOut!.symbol}`, to: `${f(newMin, tOut!.decimals, 8)} ${tOut!.symbol}` }] : p.changes,
              }
            : p,
        );
      } catch {
        /* keep the current review; it still expires on its own */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestQ?.quoteId, active, stepJob?.job.state, plan?.builtFrom]);

  // A step that went through moves the review on by itself: approval → swap (rebuilt on the newest price), and for ETH
  // through the Omega swap contract, swap → unwrap of exactly the WETH that arrived.
  useEffect(() => {
    if (!plan || !stepJob) return;
    const done = stepJob.job.state === 'confirming' || stepJob.job.state === 'finalized';
    if (!done) return;
    if (active < plan.steps.length - 1) {
      setActive(active + 1);
      setPlan((p) => (p ? { ...p, builtFrom: '' } : p));
      return;
    }
    const st = plan.steps[active];
    if (st?.id === 'swap' && plan.unwrapAfter && stepJob.job.txHash && recipient) {
      let cancelled = false;
      void (async () => {
        try {
          const r = await readClient(CHAIN).client.getTransactionReceipt({ hash: stepJob.job.txHash as `0x${string}` });
          const got = wethReceived(r.logs, UNISWAP_V3_DEPLOYMENTS[CHAIN]!.weth, recipient);
          const step = unwrapStep(CHAIN, recipient, got, Date.now());
          if (cancelled) return;
          const id = openReview(jobs(), { kind: 'swap', material: step.material, meta: { title: step.title, route: '/swap', summary: `${f(got, 18, 8)} WETH → ${f(got, 18, 8)} ETH`, environment: v.env }, simulatedAtBlock: r.blockNumber }).job.id;
          setPlan((p) => (p ? { ...p, steps: [...p.steps, step], jobIds: [...p.jobIds, id], unwrapAfter: false } : p));
          setActive((a) => a + 1);
        } catch (e) {
          if (!cancelled) setPlanError(`The swap went through, but the WETH could not be unwrapped automatically: ${(e as Error).message}`);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepJob?.job.state, active]);

  const priceReason = !tIn || !tOut
    ? 'Pick two tokens.'
    : problem
      ? PAIR_PROBLEM_TEXT[problem]
      : slippageWarning(slip) === 'invalid'
        ? `Pick a price move between 0.01% and ${MAX_SLIPPAGE_BPS / 100}%.`
        : parsed.error && !amountOk
          ? 'Fix the amount to see the price.'
          : !text.trim() || parsed.raw === 0n
            ? 'Type an amount to see the price.'
            : null;
  const loadingWord = !venueKnown ? 'Checking which route is open…' : anyMode ? 'Finding the best route…' : 'Getting the best price…';

  const swappable = anyMode ? !!aq && aq.mode !== 'quote_only' : !!q;
  const ctaReason: string | null = !recipient
    ? v.accountSource === 'watched' ? 'You’re only watching this address. Connect your wallet to swap.' : 'Connect your wallet to swap.'
    : parsed.error === 'exceeds_balance'
      ? `Not enough ${tIn?.symbol ?? ''}.`
      : parsed.error === 'insufficient_gas'
        ? 'Keep a little ETH for the network fee.'
        : gas && !gas.ok
          ? 'Not enough ETH to pay the network fee.'
          : anyMode && aq && aq.mode !== 'quote_only' && !gate.allowed
            ? gate.reason
            : active_.data && !tGate.allowed
              ? tGate.reason
              : null;
  const ctaDisabled = !swappable || !clock || clock.expired || !!ctaReason || (anyMode ? !!aq?.readOnly : !!q?.readOnly);

  const reviewing = !!plan;
  const status = active_.status === 'error' && active_.data ? 'retrying' : active_.fetching && active_.data ? 'refreshing' : 'live';

  return (
    <div className="w-page sw-page">
      <PageHeader
        kicker="Move · 04"
        title="Swap"
        stamps={
          <>
            {venue.data?.enabled ? null : <FeatureStamp id="public-swap" />}
            <OmegaRoutesWord adapter={!!adapterAddr} status={venue.data} />
          </>
        }
        lede={onHome ? 'Trade tokens on Robinhood Chain. Swaps are public on chain.' : `Trade tokens on ${chainName}. Every swap goes through Omega’s swap contract and pays the Omega fee shown (no fee-free direct route here). Swaps are public on chain.`}
      />
      <div className={`sw-grid${reviewing ? ' is-reviewing' : ''}`}>
        <section className="sw-card" aria-label="What you swap">
          <div className="sw-side">
            <AnyTokenField label="From" tokens={allTokens} value={inId} onChange={(a) => (addToken(a), setIn(assetId(a)))} chainId={CHAIN} balanceOf={bal} testId="swap-in" />
            <AmountInput
              label={`You pay (${tIn?.symbol ?? ''})`}
              reserveHint={false}
              value={text}
              onChange={(t, p) => {
                setText(t);
                setParsed(p);
              }}
              decimals={tIn?.decimals ?? 18}
              symbol={tIn?.symbol ?? ''}
              {...(tIn && bal(tIn) !== undefined ? { balance: bal(tIn)! } : {})}
              gasReserve={DEFAULT_GAS_RESERVE}
              isNativeGasAsset={tIn?.address === 'native'}
              className="sw-amount"
            />
          </div>
          <button
            type="button"
            className="sw-flip"
            aria-label="Swap direction"
            title="Swap direction"
            onClick={() => {
              setIn(outId);
              setOut(inId);
            }}
          >
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
              <path d="M6 3v12m0 0-3-3m3 3 3-3M14 17V5m0 0-3 3m3-3 3 3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <div className="sw-side sw-side--out">
            <AnyTokenField label="To" tokens={allTokens} value={outId} onChange={(a) => (addToken(a), setOut(assetId(a)))} chainId={CHAIN} balanceOf={bal} testId="swap-out" />
            <p className="sw-out" aria-live="polite" data-testid="swap-out-amount">
              {shownQuote && tOut ? (
                <>
                  <span className="sw-out__n">{f(shownQuote.expectedAmountOut as bigint, tOut.decimals, 8)}</span> <span className="sw-out__sym">{tOut.symbol}</span>
                </>
              ) : (
                <span className="sw-out__n is-empty">{active_.fetching && !priceReason ? '…' : '0.00'}</span>
              )}
            </p>
          </div>
          <div className="sw-slip">
            <span className="sw-slip__k" id="slip-k" title="If the price moves more than this before your swap runs, it is cancelled and you keep your tokens.">
              Max price move
            </span>
            {slipOpen ? (
              <>
                <div className="w-seg sw-seg" role="group" aria-labelledby="slip-k">
                  {SLIPPAGE_PRESETS_BPS.map((b) => (
                    <button key={b} type="button" aria-pressed={slip === b && !customSlip} onClick={() => (setSlip(b), setCustomSlip(''))}>
                      {b === 50 ? 'Auto' : `${(b / 100).toFixed(1)}%`}
                    </button>
                  ))}
                </div>
                <input
                  id="slip-custom"
                  className="om-input sw-slip__custom"
                  inputMode="decimal"
                  placeholder="Custom %"
                  aria-label="Custom maximum price move, in percent"
                  value={customSlip}
                  onChange={(e) => {
                    setCustomSlip(e.target.value);
                    const n = Math.round(Number(e.target.value.replace(',', '.')) * 100);
                    if (Number.isFinite(n) && n > 0) setSlip(n);
                  }}
                  aria-describedby="slip-help"
                />
              </>
            ) : (
              <button type="button" className="sw-slip__val" onClick={() => setSlipOpen(true)} data-testid="slip-change">
                {slip === 50 && !customSlip ? 'Auto · 0.5%' : `${slip / 100}%`} <span aria-hidden="true">›</span>
              </button>
            )}
          </div>
          {slippageWarning(slip) !== 'ok' ? (
            <p id="slip-help" className="w-fresh sw-slip__warn">
              {slippageWarning(slip) === 'high' ? `${slip / 100}% is a lot: you may get much less than shown.` : `Pick between 0.01% and ${MAX_SLIPPAGE_BPS / 100}%.`}
            </p>
          ) : (
            <span id="slip-help" hidden>
              Up to {slip / 100}%. If the price moves more, the swap is cancelled and you keep your tokens.
            </span>
          )}
          {linkNote ? <Note k="Link">{linkNote}</Note> : null}
          {problem ? <Note k="Can’t swap these">{PAIR_PROBLEM_TEXT[problem]}</Note> : null}
          {!problem
            ? [riskIn, riskOut].map((r) =>
                r.side ? (
                  <TokenRiskSummary
                    key={String(r.side.asset.address)}
                    side={r.side}
                    acknowledged={acks.has(String(r.side.asset.address))}
                    onAcknowledge={(on) =>
                      setAcks((prev) => {
                        const n = new Set(prev);
                        if (on) n.add(String(r.side!.asset.address));
                        else n.delete(String(r.side!.asset.address));
                        return n;
                      })
                    }
                    onRetry={r.refetch}
                  />
                ) : null,
              )
            : null}
          {v.env !== 'mainnet' ? <Note k="Network">Prices are from {chainName}. Switch to Mainnet in Settings to swap.</Note> : null}
          {!reviewing ? (
            <div className="sw-cta">
              {v.accountSource !== 'wallet' && v.accountSource !== 'watched' ? (
                <WalletCta action="swap" />
              ) : (
                <Button variant="ink" disabled={ctaDisabled} onClick={() => void startReview()} data-testid="swap-review-btn">
                  Swap
                </Button>
              )}
              {ctaReason && swappable && v.accountSource === 'wallet' ? (
                <p className="w-fresh sw-cta__why" data-testid={anyMode && aq && !gate.allowed ? 'risk-gate-reason' : !tGate.allowed ? 'twap-gate-reason' : 'swap-cta-reason'}>
                  {ctaReason}
                </p>
              ) : null}
              {planError ? <Note k="Swap" tone="warn">{planError}</Note> : null}
            </div>
          ) : null}
        </section>

        <section className={`sw-panel${reviewing ? ' is-review' : ''}`} ref={reviewRef} tabIndex={-1} aria-label={reviewing ? 'Swapping' : 'Price'} hidden={!plan && (!text.trim() || parsed.raw === 0n)}>
          {plan ? (
            <SwapRun
              chainId={CHAIN}
              plan={plan}
              active={active}
              tIn={tIn!}
              tOut={tOut!}
              onCancel={closeReview}
              onNew={() => {
                closeReview();
                setText('');
                setParsed({ raw: null, error: null });
              }}
              onAcceptPrice={() => setPlan((p) => (p ? { ...p, changes: [], seenMin: p.Q.minimumReceived as bigint } : p))}
              onStopped={(m) => {
                closeReview();
                setPlanError(m);
              }}
            />
          ) : priceReason ? (
            <div className="sw-empty">
              <p className="sw-empty__t">{priceReason}</p>
            </div>
          ) : active_.status === 'error' && !active_.data && active_.errorName === 'NoRouteError' ? (
            // No pool can fill this amount: a plain answer, not an error screen (a price read never moves money).
            <div className="sw-empty" role="status" data-testid="no-route">
              <p className="sw-empty__t">{active_.error}</p>
              <Button variant="outline" size="sm" onClick={active_.refetch}>
                Try again
              </Button>
            </div>
          ) : active_.status === 'error' && !active_.data ? (
            <ErrorState code={active_.errorCode ?? 'unknown'} params={errorParams({ lastUpdated: active_.updatedAt ? new Date(active_.updatedAt).toLocaleTimeString() : undefined })} onAction={recovery} hideActions={DEV_ONLY_ACTIONS} {...(active_.error ? { detail: active_.error } : {})} />
          ) : !active_.data || !clock ? (
            <div className="sw-empty" role="status">
              <p className="sw-empty__t">
                <span className="sw-spin" aria-hidden="true" /> {loadingWord}
              </p>
              {active_.slow ? <p className="w-fresh">The network is slow to answer. Still trying.</p> : null}
            </div>
          ) : (
            <>
              {anyMode && aq ? (
                <AnyQuoteReceipt q={aq} tIn={tIn!} tOut={tOut!} clock={clock} status={status} onRequote={anyQuote.refetch} gasOk={gas && parsed.error === null ? gas.ok : null} />
              ) : q ? (
                <QuoteReceipt q={q} tIn={tIn!} tOut={tOut!} clock={clock} status={status} onRequote={quote.refetch} gasOk={gas && parsed.error === null ? gas.ok : null} amount={amount!} />
              ) : null}
              {anyMode && aq && aq.mode === 'quote_only' ? (
                <Note k="Price only" tone="warn">
                  <span data-testid="price-only-reason">{aq.priceOnlyReason ?? ANY_TOKEN_TEXT.quoteOnly}</span> You can see the price, but you can’t swap on this route yet.
                </Note>
              ) : null}
              {twap ? <TwapNote t={twap} acknowledged={twapAck} onAcknowledge={setTwapAck} /> : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function freshWord(status: 'live' | 'refreshing' | 'retrying', ageMs: number): string {
  const s = Math.round(ageMs / 1000);
  if (status === 'retrying') return 'network busy · retrying';
  if (status === 'refreshing') return 'updating…';
  return s < 2 ? 'just now' : `${s} s ago`;
}

function PriceStamp({ clock, status, onRequote }: { clock: ReturnType<typeof quoteClock>; status: 'live' | 'refreshing' | 'retrying'; onRequote: () => void }) {
  if (clock.expired) {
    return (
      <button type="button" className="om-linkbtn" onClick={onRequote}>
        Get a new price
      </button>
    );
  }
  return (
    <span className={`sw-live${status === 'retrying' ? ' is-retry' : ''}`} title="The price refreshes by itself every 10 seconds">
      <i aria-hidden="true" /> Live · {freshWord(status, clock.ageMs)}
    </span>
  );
}

function rateText(Q: Quote, tIn: Asset, tOut: Asset): string {
  const ain = Number(formatUnits(Q.amountIn as bigint, tIn.decimals, { fixedDecimals: Math.min(tIn.decimals, 12) }).replace(/,/g, ''));
  const out = Number(formatUnits(Q.expectedAmountOut as bigint, tOut.decimals, { fixedDecimals: Math.min(tOut.decimals, 12) }).replace(/,/g, ''));
  if (!ain || !out) return '';
  const r = out / ain;
  return `1 ${tIn.symbol} = ${r >= 1000 ? r.toLocaleString('en-US', { maximumFractionDigits: 2 }) : r.toPrecision(6)} ${tOut.symbol}`;
}

/** Shown only when one side is not a checked registry token: then the full addresses matter. */
const needsPair = (a: Asset, b: Asset) => a.verification !== 'verified' || b.verification !== 'verified';

function Details({ summary, children, testId }: { summary: string; children: ReactNode; testId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="sw-more" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} {...(testId ? { 'data-testid': testId } : {})}>
      <summary>{summary}</summary>
      {open ? children : null}
    </details>
  );
}

/** Only what needs the user's attention: a big price move for this amount, or too little ETH for the fee. */
function SwapWarnings({ impact, gasOk }: { impact: ReturnType<typeof impactLevel>; gasOk: boolean | null }) {
  if (impact === 'low' && gasOk !== false) return null;
  return (
    <div className="w-stack" data-testid="swap-warnings">
      {impact !== 'low' ? (
        <Note k="Price" tone="warn">
          {impact === 'notable' ? 'This amount moves the price a bit.' : 'This amount moves the price a lot. Try a smaller amount.'}
        </Note>
      ) : null}
      {gasOk === false ? (
        <Note k="ETH" tone="warn">
          Not enough ETH for the network fee.
        </Note>
      ) : null}
    </div>
  );
}

function QuoteReceipt({ q, tIn, tOut, clock, status, onRequote, gasOk, amount }: { q: SwapQuote; tIn: Asset; tOut: Asset; clock: ReturnType<typeof quoteClock>; status: 'live' | 'refreshing' | 'retrying'; onRequote: () => void; gasOk: boolean | null; amount: bigint }) {
  const Q = q.quote;
  const impact = impactLevel(Q.priceImpactBps);
  return (
    <Receipt title="Price" stamp={<PriceStamp clock={clock} status={status} onRequote={onRequote} />} aria-label="Swap price" className="sw-receipt">
      {clock.expired ? <ErrorState code="expired_quote" onAction={onRequote} /> : null}
      {needsPair(tIn, tOut) ? <TokenPair from={like(tIn)} to={like(tOut)} testId="swap-pair" /> : null}
      <p className="sw-rate">{rateText(Q, tIn, tOut)}</p>
      <RuledList aria-label="Price details" dense>
        <Row label="Minimum you get" value={`${f(Q.minimumReceived as bigint, tOut.decimals, 8)} ${tOut.symbol}`} className="om-row--strong" />
        <Row label="Omega fee" value="None" />
      </RuledList>
      <SwapWarnings impact={impact} gasOk={gasOk} />
      <Details summary="More details">
        <RuledList aria-label="More price details" dense>
          <Row label="Route" value={`Uniswap v3 ${(q.best.fee / 10_000).toFixed(2)}%`} />
          <Row label="Average price (30 min)" value={twapRowText(q.twap)} unknown={q.twap.status === 'unavailable'} />
          <Row label="Price good for" value={clock.expired ? 'Expired' : `${clock.secondsLeft} s (refreshes by itself)`} />
        </RuledList>
      </Details>
      <Details summary="Compare with other places">
        <SwapCompare tIn={tIn} tOut={tOut} amountIn={amount} v3Out={q.quote.expectedAmountOut} v3Route={`Uniswap v3 fee tier ${q.best.fee / 10_000}%`} />
      </Details>
    </Receipt>
  );
}

function AnyQuoteReceipt({ q, tIn, tOut, clock, status, onRequote, gasOk }: { q: AnyTokenQuote; tIn: Asset; tOut: Asset; clock: ReturnType<typeof quoteClock>; status: 'live' | 'refreshing' | 'retrying'; onRequote: () => void; gasOk: boolean | null }) {
  const Q = q.quote;
  return (
    <Receipt
      title="Price"
      stamp={<PriceStamp clock={clock} status={status} onRequote={onRequote} />}
      aria-label="Swap price"
      data-route-mode={q.mode}
      className="sw-receipt"
    >
      {clock.expired ? <ErrorState code="expired_quote" onAction={onRequote} /> : null}
      {needsPair(tIn, tOut) ? <TokenPair from={like(tIn)} to={like(tOut)} testId="swap-pair" /> : null}
      <p className="sw-rate">{rateText(Q, tIn, tOut)}</p>
      <RuledList aria-label="Price details" dense>
        <Row label="Minimum you get" value={`${f(Q.minimumReceived as bigint, tOut.decimals, 8)} ${tOut.symbol}`} className="om-row--strong" />
        <Row label="Omega fee" value={q.mode === 'omega' && q.omegaFee ? q.omegaFee.text : q.mode === 'direct' ? 'None' : q.adapter ? `${(q.wouldBeFeeBps / 100).toFixed(2)}% (this route can’t run yet)` : `Would be ${(q.wouldBeFeeBps / 100).toFixed(2)}% once live`} />
      </RuledList>
      <SwapWarnings impact={q.priceImpactBps === null ? 'low' : impactLevel(q.priceImpactBps)} gasOk={gasOk} />
      <Details summary="More details">
        <RuledList aria-label="More price details" dense>
          <Row label="Route" value={q.route.legLabels.join(' → ')} />
          <Row label="Average price (30 min)" value={twapRowText(q.twap)} unknown={q.twap.status === 'unavailable' || q.twap.status === 'not_applicable'} />
          <Row label="Price good for" value={clock.expired ? 'Expired' : `${clock.secondsLeft} s (refreshes by itself)`} />
        </RuledList>
        {q.omegaOpensAt && q.mode === 'direct' ? <p className="w-fresh" data-testid="omega-opens">{omegaOpensText(q.omegaOpensAt)}</p> : null}
      </Details>
    </Receipt>
  );
}

function stepText(id: SwapStep['id'], mode: Mode): string {
  if (id === 'approve') return mode === 'omega' ? 'Let the Omega swap contract use exactly this amount.' : 'Let Uniswap use exactly this amount.';
  if (id === 'unwrap') return 'Turn the WETH you got into ETH. No fee.';
  if (mode === 'omega') return 'Through the Omega swap contract.';
  return 'Cancelled if you would get less than the minimum.';
}

/** One-click swap: the steps run one after another in the wallet; no review screen in between. */
function SwapRun({ chainId: CHAIN, plan, active, tIn, tOut, onCancel, onNew, onAcceptPrice, onStopped }: { chainId: number; plan: Plan; active: number; tIn: Asset; tOut: Asset; onCancel: () => void; onNew: () => void; onAcceptPrice: () => void; onStopped: (message: string) => void }) {
  const all = useJobs();
  const states = plan.jobIds.map((id) => all.find((j) => j.job.id === id)?.job.state);
  const allDone = states.length > 0 && states.every((s) => s === 'confirming' || s === 'finalized') && !plan.unwrapAfter;
  const sent = states.some((s) => s && s !== 'review' && s !== 'rejected');
  const step = plan.steps[active]!;
  const last = all.find((j) => j.job.id === plan.jobIds[plan.jobIds.length - 1])?.job;
  const hash = last?.txHash;
  const url = allDone && hash ? explorerTxUrl(CHAIN, hash) : undefined;
  return (
    <div className="sw-review" data-testid="swap-review">
      <header className="sw-review__h">
        <h2 className="sw-review__t">{allDone ? 'Swap done' : 'Swapping'}</h2>
        {!sent ? (
          <button type="button" className="om-linkbtn" onClick={onCancel} data-testid="swap-review-back">
            Cancel
          </button>
        ) : allDone ? (
          <Button variant="outline" size="sm" onClick={onNew} data-testid="swap-new">
            New swap
          </Button>
        ) : null}
      </header>
      <p className="sw-rate" data-testid="swap-run-summary">
        {f(plan.Q.amountIn as bigint, tIn.decimals, 8)} {tIn.symbol} → at least {f(plan.Q.minimumReceived as bigint, tOut.decimals, 8)} {tOut.symbol}
      </p>
      {plan.steps.length > 1 ? (
        <ol className="sw-steps" aria-label="Swap steps">
          {plan.steps.map((st, i) => {
            const s = states[i];
            const done = s === 'confirming' || s === 'finalized';
            return (
              <li key={`${st.id}-${i}`} className={done ? 'is-done' : i === active ? 'is-current' : 'is-todo'}>
                <span className="sw-steps__n">{done ? '✓' : i + 1}</span>
                <span>
                  <b>{st.title}</b> <span className="w-fresh">{stepText(st.id, plan.mode)}</span>
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
      {allDone ? (
        <p className="w-fresh" data-testid="tx-confirmed">
          Done. Your balances are updated.{url ? <> <ExtLink href={url}>View on explorer</ExtLink></> : null}
        </p>
      ) : plan.changes.length ? (
        <Note k="Price changed" tone="warn">
          You now get at least {plan.changes[0]!.to} (was {plan.changes[0]!.from}).{' '}
          <button type="button" className="om-linkbtn" onClick={onAcceptPrice} data-testid="swap-accept-price">
            Swap at the new price
          </button>
        </Note>
      ) : (
        // `last`: a wallet switched to this network for the swap (Base) is switched back only after the last step; switching
        // back between the approval and the swap would cancel the swap step ("wallet changed network").
        <AutoSend key={plan.jobIds[active]} jobId={plan.jobIds[active]!} kind={step.id === 'approve' ? 'approve' : 'swap'} step={step} waiting={plan.builtFrom === ''} last={active === plan.steps.length - 1 && !plan.unwrapAfter} onStopped={onStopped} />
      )}
    </div>
  );
}

/** The average-price warning (round 4). A move against the user needs an explicit “continue anyway”. */
function TwapNote({ t, acknowledged, onAcknowledge }: { t: TwapCheck; acknowledged: boolean; onAcknowledge: (on: boolean) => void }) {
  const w = twapWarningText(t);
  if (!w) return null;
  return (
    <div data-testid="twap-note" data-status={t.status}>
      <Note k={w.title} tone={w.tone === 'warn' ? 'warn' : 'plain'}>
        {w.body}
        {t.needsConfirm ? (
          <label className="w-row" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} data-testid="twap-ack" />
            <span>Continue anyway: I understand the price just moved against me.</span>
          </label>
        ) : null}
      </Note>
    </div>
  );
}

/** Token check for one side (cached per address for a few minutes; re-run on demand). */
function useRiskReport(CHAIN: number, asset: Asset | undefined): { side: RiskSideState | null; refetch: () => void } {
  const addr = asset && asset.address !== 'native' ? String(asset.address) : null;
  const r = useQuery<TokenRiskReport>(addr ? `risk:${CHAIN}:${addr}` : null, async () => {
    const rc = readClient(CHAIN);
    const report = await checkTokenRisk(rc, addr!);
    return { data: report, source: rc.provider, block: report.blockNumber };
  }, { maxAgeMs: 180_000, timeoutMs: 45_000, slowMs: 8_000 });
  if (!asset || !addr) return { side: null, refetch: r.refetch };
  return { side: { asset, loading: r.fetching, ...(r.data ? { report: r.data } : {}), ...(r.status === 'error' && r.error ? { error: r.error } : {}) }, refetch: r.refetch };
}

/**
 * Omega swap routes, from the chain (not from the static feature list): "Live" once the Uniswap v3 venue is on on the
 * Omega swap contract (the OmegaSwapRouter on 4663: on since it was deployed), else "Launching soon · opens <time>".
 * Nothing while the read is pending.
 */
function OmegaRoutesWord({ adapter, status }: { adapter: boolean; status: UniversalVenueStatus | undefined }) {
  if (!adapter || !status) return null;
  return (
    <span className="w-stampwrap" data-testid="omega-routes-state" data-state={status.enabled ? 'live' : 'soon'} title="Swaps through the Omega swap contract (Omega fee), read live from the chain">
      {status.enabled ? <StateWord label="Live" /> : <StateWord label="Launching soon" detail={status.opensAt ? `Omega routes ${formatOpensAt(status.opensAt)}` : 'Omega routes'} />}
    </span>
  );
}
