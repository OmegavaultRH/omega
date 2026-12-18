import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { AmountInput, Button, EmptyState, useFeedback, Field, Receipt, Row, RuledList, Stamp, Tabs, type AmountParse } from '@omega/design';
import { confirmPeriodSeconds, quoteEthRetryableGas, wrapperFee, explorerTxUrl, observeDeposit, observeWithdrawalClaim, parentAccountHasCode, quoteErc20Deposit, readErc20Metadata, type CanonicalBridgeDeployment, type DepositObservation, type Erc20DepositQuote, type WithdrawalClaimObservation, type WithdrawalClaimState } from '@omega/chain';
import { formatUnits } from '@omega/domain';
import { DEFAULT_GAS_RESERVE } from '../flows/amountInput.ts';
import { PageHeader, Section, Note, QueryView, ExtLink, fmtDate, shortHex } from '../app/ui.tsx';
import { useJobs, useView, useWallet } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { useWalletHoldings } from '../data/hooks.ts';
import { bridgeFor, CANONICAL_BRIDGE_INFO, chainName, challengeText, claimSteps, planClaim, planDepositEth, planDepositEthViaOmega, planErc20Deposit, planRedeem, planWithdrawEth, RETRYABLE_TEXT, type BridgeStep } from '../flows/bridge.ts';
import { omegaBridgeFee, omegaFeeText } from '../flows/fees.ts';
import { useFeeTable } from '../components/FeeSchedule.tsx';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { TxFlow } from '../components/TxFlow.tsx';
import { AutoSend, SENT_STATES } from '../components/AutoSend.tsx';
import { AnalysisView } from '../components/Findings.tsx';
import { useStore } from '../lib/store.ts';
import { activeBridgeTx, ChainMark, FILL_WORD, fillPlain, PartnerTrack, RouteCompare, usePartnerFill, XChainTrack, type BridgeProgressInfo, type PartnerBuilt } from './BridgeRoutes.tsx';
import { TokenChip } from '../components/TokenPicture.tsx';
import { track, trackedDeposits, trackedWithdrawals } from '../flows/bridgeTracked.ts';
import { checkRecipientSync } from '../flows/send.ts';
import type { Asset } from '@omega/domain';

/**
 * A typed recipient (empty = your own address): checksum, zero address, a token contract, a look-alike of a saved
 * address. Returns the reason it is refused, or null.
 */
export function customRecipientError(raw: string, me: string | null, token?: Pick<Asset, 'address' | 'symbol'>): string | null {
  if (!raw.trim()) return null;
  const c = checkRecipientSync(raw, me, token as Asset | undefined);
  if (c.level === 'invalid' || c.level === 'block' || c.lookalikeOf) return c.text;
  return null;
}

/** Exact amount (trailing zeros trimmed, never rounded). */
const f = (raw: bigint, dec = 18, _max?: number) => formatUnits(raw, dec);

export default function Bridge() {
  const v = useView();
  const d = bridgeFor(v.env);
  // The official bridge (about 6.4 days out) is no longer offered here. /bridge#official still opens it, so anyone
  // with an official transfer in flight can finish it, and its tracker shows up by itself while one is open.
  const official = typeof location !== 'undefined' && location.hash === '#official';
  const openOut = useStore(trackedWithdrawals).length + useStore(trackedDeposits).length > 0;
  return (
    <div className="w-page br-page">
      <PageHeader kicker="Move" title="Bridge" lede="Move money between chains in seconds." />
      {official && d ? (
        <>
          <div className="w-split">
            <Deposit d={d} />
            <Withdraw d={d} />
          </div>
          <div className="br-track">
            <Track d={d} />
            {v.env === 'mainnet' ? <PartnerTrack /> : null}
            {v.env === 'mainnet' ? <XChainTrackSection /> : null}
          </div>
        </>
      ) : (
        <>
          <PartnerRoutes challengeSeconds={d ? confirmPeriodSeconds(d) : 553_000} onOfficial={() => undefined} />
          <div className="br-track">
            {d && openOut ? <Track d={d} /> : null}
            {v.env === 'mainnet' ? <PartnerTrack /> : null}
            {v.env === 'mainnet' ? <XChainTrackSection /> : null}
          </div>
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ partner routes
function PartnerRoutes({ challengeSeconds, onOfficial }: { challengeSeconds: number; onOfficial: () => void }) {
  const v = useView();
  const [built, setBuilt] = useState<(Built & { summary: string; progress?: BridgeProgressInfo }) | null>(null);
  // One click (owner 2026-12-17): "Bridge" on a route goes straight to the wallet, no review screen.
  if (built) return <StepsAuto built={built} onClose={() => setBuilt(null)} />;
  return (
    <RouteCompare
      challengeSeconds={challengeSeconds}
      onCanonical={onOfficial}
      onBuilt={(b: PartnerBuilt) => setBuilt({ steps: b.steps, jobIds: openSteps(b.steps, b.summary, v.env), values: b.values, after: b.after, summary: b.summary, ...(b.progress ? { progress: b.progress } : {}) })}
    />
  );
}

/**
 * One-click bridge: sends each step straight to the wallet (AutoSend: same checks as the review, no review screen) and
 * shows the transfer as one card: wallet → sent → arrived. A later step (the deposit after an approval) is sent only
 * once the earlier one is confirmed, so it can't fail for a missing approval.
 */
function StepsAuto({ built, onClose }: { built: Built & { summary: string; progress?: BridgeProgressInfo }; onClose: () => void }) {
  const all = useJobs();
  const [stopped, setStopped] = useState<string | null>(null);
  const tracked = useRef(new Set<string>());
  const states = built.jobIds.map((id) => all.find((j) => j.job.id === id)?.job);
  const sent = (st?: string) => !!st && SENT_STATES.has(st);
  const confirmed = (j?: { state: string; flow?: string }) => !!j && (j.state === 'confirming' || j.state === 'finalized' || (j.flow === 'bridge' && sent(j.state)));
  // Report each sent step once (tracking of partner and Omega bridge transfers).
  useEffect(() => {
    states.forEach((j, i) => {
      if (j?.txHash && !tracked.current.has(j.id)) {
        tracked.current.add(j.id);
        built.after?.(j.txHash as `0x${string}`, built.steps[i]!);
      }
    });
  });
  const lastIdx = built.steps.length - 1;
  const main = states[lastIdx];
  const mainHash = main?.txHash as `0x${string}` | undefined;
  // The card shows this transfer; the tracker list below leaves it out while the card is open.
  useEffect(() => {
    if (!mainHash) return;
    activeBridgeTx.set((a) => [...a.filter((x) => x !== mainHash), mainHash]);
    return () => activeBridgeTx.set((a) => a.filter((x) => x !== mainHash));
  }, [mainHash]);
  const active = states.findIndex((j, i) => (i < lastIdx ? !confirmed(j) : !sent(j?.state)));
  const p = built.progress;
  const fillQ = usePartnerFill(mainHash && p && p.provider !== 'omega' ? { provider: p.provider, originChainId: p.from, txHash: mainHash, ...(p.requestId ? { requestId: p.requestId } : {}) } : null);
  const fill = fillQ.data?.fill.status;
  const fw = fill ? FILL_WORD[fill] ?? FILL_WORD.unknown! : null;
  const arrived = fw?.tone === 'done';
  const trouble = fw?.tone === 'warn';
  // Signed and sent: the popup (BridgeWatch) follows it from here, and the bridge form comes back right away.
  const { toast } = useFeedback();
  useEffect(() => {
    if (!mainHash || !p) return;
    if (p.provider === 'omega') toast({ key: `bridge:${mainHash}`, title: 'Bridging', body: `${p.send} → ${chainName(p.to)} via the Omega bridge. A relayer pays out, usually within minutes. Follow it on the Bridge page.`, stamp: 'pending', timeout: 12000 });
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mainHash]);
  const failedJob = states.find((j) => j && (j.state === 'failed' || j.state === 'dropped'));
  const step = active === -1 ? null : built.steps[active]!;
  const w = useWallet();
  const wrongNet = step && w.status === 'connected' && w.chainId !== step.tx.chainId ? step.tx.chainId : null;
  const prevPending = active > 0 && !confirmed(states[active - 1]);
  const sentUrl = mainHash && p ? explorerTxUrl(p.from, mainHash) : undefined;
  const from = p?.from ?? built.steps[lastIdx]!.tx.chainId;
  const to = p?.to;
  type S = 'done' | 'now' | 'todo' | 'bad';
  const walletState: S = sent(main?.state) ? 'done' : stopped ? 'bad' : 'now';
  const sentState: S = !mainHash ? 'todo' : failedJob ? 'bad' : p?.provider === 'omega' || (fill && fill !== 'not_indexed' && fill !== 'waiting' && fill !== 'unknown') ? 'done' : 'now';
  const arriveState: S = arrived ? 'done' : trouble ? 'bad' : sentState === 'done' ? 'now' : 'todo';
  const title = stopped ? 'Not sent' : arrived ? 'Arrived' : trouble ? fw!.word : mainHash ? 'On its way' : 'Confirm in your wallet';
  const items: { k: string; t: string; d: string; s: S }[] = [
    ...built.steps.slice(0, lastIdx).map((st, i) => ({ k: st.id, t: st.title, d: confirmed(states[i]) ? 'Done' : states[i]?.txHash ? 'Waiting for the network…' : 'Approve in your wallet', s: (confirmed(states[i]) ? 'done' : stopped && i === active ? 'bad' : i === active ? 'now' : 'todo') as S })),
    { k: 'wallet', t: 'Confirm in your wallet', d: walletState === 'done' ? 'Signed' : walletState === 'bad' ? 'Not signed' : prevPending ? 'After the step above' : wrongNet ? `First your wallet switches to ${chainName(wrongNet)}` : 'Your wallet is asking now', s: prevPending && walletState === 'now' ? 'todo' : walletState },
    { k: 'sent', t: `Sent from ${chainName(from)}`, d: sentState === 'done' ? `${p?.send ?? ''} left your wallet` : sentState === 'now' ? 'Waiting for the bridge to pick it up' : sentState === 'bad' ? failedJob?.error?.message ?? 'It did not go through' : '', s: sentState },
    { k: 'arrive', t: to ? `Arrives on ${chainName(to)}` : 'Arrives', d: arrived ? `${p?.receive ?? ''} delivered` : arriveState === 'bad' ? fillPlain(fill) : arriveState === 'now' ? (p?.provider === 'omega' ? 'A relayer pays out, usually within minutes' : `Usually ${p?.eta ?? 'a minute or two'}`) : p?.eta ? `Usually ${p.eta}` : '', s: arriveState },
  ];
  return (
    <div className={`br-card br-prog${arrived ? ' is-done' : ''}${stopped || trouble ? ' is-bad' : ''}`} data-testid="bridge-auto" role="status" aria-live="polite">
      <div className="br-prog__head">
        <h2 className="br-prog__t">{title}</h2>
        {p ? <span className="br-prog__via">via {p.routeName}</span> : null}
      </div>
      {p && to ? (
        <div className="br-prog__amts">
          <div className="br-prog__side">
            <ChainMark id={from} size={28} />
            <span>
              <b className="om-data">{p.send}</b>
              <span>{chainName(from)}</span>
            </span>
          </div>
          <div className={`br-prog__lane is-${arrived ? 'done' : stopped || trouble ? 'bad' : mainHash ? 'move' : 'wait'}`} aria-hidden="true">
            <span className="br-prog__bead" />
          </div>
          <div className="br-prog__side is-to">
            <span>
              <b className="om-data">{arrived ? '' : '≈ '}{p.receive}</b>
              <span>{chainName(to)}</span>
            </span>
            <ChainMark id={to} size={28} />
          </div>
        </div>
      ) : (
        <p className="br-prog__sum">{built.summary}</p>
      )}
      <ol className="br-prog__steps">
        {items.map((it) => (
          <li key={it.k} className={`is-${it.s}`}>
            <span className="br-prog__dot" aria-hidden="true">
              {it.s === 'done' ? (
                <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 6.3 5 8.6 9.5 3.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
              ) : it.s === 'bad' ? '!' : null}
            </span>
            <span className="br-prog__st">
              <b>{it.t}</b>
              {it.d ? <span>{it.d}</span> : null}
            </span>
          </li>
        ))}
      </ol>
      {stopped ? <p className="br-prog__err" role="alert">{stopped}</p> : null}
      {step && !stopped ? <AutoSend key={built.jobIds[active]} jobId={built.jobIds[active]!} kind="bridge" step={step} waiting={prevPending} quiet last={active === lastIdx} onStopped={setStopped} /> : null}
      <div className="br-prog__foot">
        {sentUrl ? <ExtLink href={sentUrl}>View on explorer</ExtLink> : <span />}
        {mainHash || stopped ? (
          <Button variant={arrived || stopped ? 'ink' : 'outline'} size="sm" onClick={onClose} data-testid="bridge-new">
            {stopped ? 'Back' : arrived ? 'Bridge again' : 'New bridge'}
          </Button>
        ) : null}
      </div>
      {mainHash && !arrived && !stopped ? <p className="br-prog__fine">You can leave this page. The transfer keeps going and shows under Your transfers.</p> : null}
    </div>
  );
}

/** Omega bridge transfers: refund / close steps open the same review as every other bridge step. */
function XChainTrackSection() {
  const v = useView();
  const [built, setBuilt] = useState<Built | null>(null);
  if (built) return <StepsReview built={built} onClose={() => setBuilt(null)} />;
  return <XChainTrack onBuilt={(b: PartnerBuilt) => setBuilt({ steps: b.steps, jobIds: openSteps(b.steps, b.summary, v.env), values: b.values, after: b.after })} />;
}

// ------------------------------------------------------------------------------------------------ review
interface Built {
  steps: BridgeStep[];
  jobIds: string[];
  values: (s: BridgeStep) => Record<string, unknown>;
  after?: (hash: `0x${string}`, s: BridgeStep) => void;
}

function openSteps(steps: BridgeStep[], summary: string, env: ReturnType<typeof useView>['env']): string[] {
  return steps.map((st) => openReview(jobs(), { kind: st.kind, material: st.material, meta: { title: st.title, route: '/bridge', summary, environment: env } }).job.id);
}

function StepsReview({ built, onClose }: { built: Built; onClose: () => void }) {
  const [active, setActive] = useState(0);
  const step = built.steps[active]!;
  const jobId = built.jobIds[active]!;
  return (
    <div className="w-stack" data-testid="bridge-review">
      {built.steps.length > 1 ? (
        <ol className="w-steps" aria-label="Bridge steps">
          {built.steps.map((st, i) => (
            <li key={st.id} className={`w-step ${i < active ? 'is-done' : i === active ? 'is-current' : 'is-todo'}`}>
              <span className="w-step__n">{i + 1}</span>
              <div>
                <p className="w-step__t">{st.title}</p>
                <p className="w-step__d">{chainName(st.tx.chainId)}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      <TxFlow
        key={jobId}
        jobId={jobId}
        kind="bridge"
        tx={step.tx}
        material={step.material}
        action={step.title}
        values={built.values(step) as never}
        checks={step.checks}
        onClose={onClose}
        onSubmitted={(h) => {
          built.after?.(h, step);
          if (active < built.steps.length - 1) setActive(active + 1);
        }}
      >
        <details>
          <summary className="om-micro">Details for experts: raw transaction</summary>
          <pre className="w-pre" data-testid="raw-tx">{JSON.stringify({ chainId: step.tx.chainId, from: step.material.from, to: step.tx.to, value: step.tx.value.toString(), data: step.tx.data }, null, 2)}</pre>
        </details>
      </TxFlow>
      {active < built.steps.length - 1 ? <Note k="Order">Sign step {active + 1} first. The deposit step opens after its transaction is submitted; if the approval is not final yet, the deposit may revert, so wait for it to finalize before authorizing the next step.</Note> : null}
      <p className="om-micro">What you are approving, read back from the transaction itself</p>
      <AnalysisView report={step.analysis} source="Local analyzer" />
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ deposit
function Deposit({ d }: { d: CanonicalBridgeDeployment }) {
  const [mode, setMode] = useState<'eth' | 'erc20'>('eth');
  return (
    <Section n="01" title={`Move money to ${chainName(d.l2ChainId)}`} aside={<span className="om-micro">official bridge · from {chainName(d.l1ChainId)}</span>}>
      <Tabs label="Asset" items={[{ id: 'eth', label: 'ETH' }, { id: 'erc20', label: 'Other tokens' }]} value={mode} onChange={(x) => setMode(x as 'eth' | 'erc20')} numbered={false}>
        {mode === 'eth' ? <DepositEth d={d} /> : <DepositErc20 d={d} />}
      </Tabs>
    </Section>
  );
}

function useParentBalance(d: CanonicalBridgeDeployment, account: `0x${string}` | null) {
  return useQuery<{ wei: bigint; hasCode: boolean }>(account ? `bridge:l1:${d.l1ChainId}:${account}` : null, async () => {
    const rc = readClient(d.l1ChainId);
    const [wei, hasCode, block] = await Promise.all([rc.client.getBalance({ address: account! }), parentAccountHasCode(rc, account!), rc.client.getBlockNumber()]);
    return { data: { wei, hasCode }, source: rc.provider, block };
  }, { refetchMs: 30_000, timeoutMs: 15_000 });
}

function DepositEth({ d }: { d: CanonicalBridgeDeployment }) {
  const v = useView();
  const l1 = useParentBalance(d, v.account);
  const fees = useFeeTable(d.l1ChainId);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [err, setErr] = useState<string | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  if (built) return <StepsReview built={built} onClose={() => setBuilt(null)} />;
  return (
    <form
      className="w-stack"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(null);
        if (!v.account) return setErr('Connect a wallet first.');
        if (l1.data?.hasCode) return setErr(`This is a smart account on ${chainName(d.l1ChainId)} (it has code, e.g. an EIP-7702 delegation). The money would arrive at a different address on ${chainName(d.l2ChainId)} that you may not control (an aliased address), so Omega does not build it.`);
        if (!l1.data) return setErr(`Your ${chainName(d.l1ChainId)} account could not be read yet. Try again in a moment.`);
        if (!parsed.raw || parsed.error) return setErr('Enter a valid amount.');
        const amount = parsed.raw;
        const omega = omegaBridgeFee(fees.data, d.l1ChainId);
        const account = v.account;
        void (async () => {
        let step: BridgeStep;
        try {
          step = omega ? planDepositEthViaOmega(d, account, account, amount, await quoteEthRetryableGas(readClient(d.l1ChainId), readClient(d.l2ChainId), d.l1.inbox), omega) : planDepositEth(d, account, amount);
        } catch (e) {
          return setErr((e as Error).message.slice(0, 300));
        }
        const net = omega ? wrapperFee(amount, omega.bps).net : amount;
        setBuilt({
          steps: [step],
          jobIds: openSteps([step], `${f(amount)} ETH → ${chainName(d.l2ChainId)}`, v.env),
          after: (h) => track(trackedDeposits, h),
          values: () => ({
            origin: 'Omega web (this page)',
            account: v.account ?? '',
            chain: `${chainName(d.l1ChainId)} ${d.l1ChainId} → ${chainName(d.l2ChainId)} ${d.l2ChainId}`,
            recipient: `${v.account} on ${chainName(d.l2ChainId)} (your own address${omega ? '' : '; depositEth always credits the sender'})`,
            amount: `${f(amount)} ETH`,
            balanceChange: [
              { label: `− ${chainName(d.l1ChainId)}`, value: `${f(step.tx.value)} ETH now${omega ? ' (includes bridge gas; unused gas is refunded on arrival)' : ''}` },
              { label: `+ ${chainName(d.l2ChainId)}`, value: `${f(net)} ETH in about 10 minutes` },
            ],
            permissions: [],
            feeProvider: '0 (official bridge; no delivery fee for ETH)',
            feeNetwork: `${chainName(d.l1ChainId)} gas for this transaction, set by your wallet`,
            feeOmega: omegaFeeText(fees.data, d.l1ChainId, 'BRIDGE_OFFICIAL', amount, (x) => `${f(x)} ETH`),
            slippage: 'Not applicable',
            minReceived: `${f(net)} ETH`,
            expiresAt: Date.now() + 10 * 60_000,
          }),
        });
        })();
      }}
    >
      <AmountInput label="Amount (ETH)" value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={18} symbol="ETH" {...(l1.data ? { balance: l1.data.wei } : {})} gasReserve={DEFAULT_GAS_RESERVE} isNativeGasAsset />
      <p className="om-micro">
        Balance on {chainName(d.l1ChainId)}: {l1.data ? `${f(l1.data.wei)} ETH` : v.account ? 'reading…' : 'n/a'} {l1.source ? `· ${l1.source}` : ''}
      </p>
      <Note k="Where it goes">The ETH arrives at your same address on {chainName(d.l2ChainId)}. Smart accounts can’t use this here, because their money would land at a different address.</Note>
      {err ? <Note k="Please check" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="ink" arrow>
          Build and review deposit
        </Button>
      </div>
    </form>
  );
}

function DepositErc20({ d }: { d: CanonicalBridgeDeployment }) {
  const v = useView();
  const fees = useFeeTable(d.l1ChainId);
  const [token, setToken] = useState('');
  const [recipient, setRecipient] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<{ q: Erc20DepositQuote; symbol: string; decimals: number; amount: bigint; to: `0x${string}` } | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const tokenOk = /^0x[0-9a-fA-F]{40}$/.test(token.trim());
  const meta = useQuery(tokenOk ? `bridge:l1token:${d.l1ChainId}:${token.trim().toLowerCase()}` : null, async () => {
    const m = await readErc20Metadata(readClient(d.l1ChainId), token.trim() as `0x${string}`);
    return { data: m, source: m.provider, block: m.blockNumber };
  });
  const decimals = meta.data?.decimals ?? null;
  if (built) return <StepsReview built={built} onClose={() => (setBuilt(null), setQuote(null))} />;
  const getQuote = async () => {
    setErr(null);
    setQuote(null);
    if (!v.account) return setErr('Connect a wallet first.');
    if (!tokenOk || decimals === null) return setErr(`Enter a token address on ${chainName(d.l1ChainId)} with readable decimals.`);
    if (!parsed.raw || parsed.error) return setErr('Enter a valid amount.');
    const to = (recipient.trim() || v.account) as `0x${string}`;
    const bad = customRecipientError(recipient, v.account, { address: token.trim().toLowerCase() as `0x${string}`, symbol: meta.data?.symbol ?? 'token' });
    if (bad) return setErr(bad);
    if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return setErr('The recipient should be an address starting with 0x.');
    setBusy(true);
    try {
      const q = await quoteErc20Deposit(readClient(d.l1ChainId), readClient(d.l2ChainId), d.l2ChainId, { l1Token: token.trim() as `0x${string}`, from: v.account, to, amount: parsed.raw });
      setQuote({ q, symbol: meta.data?.symbol ?? 'token', decimals, amount: parsed.raw, to });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="w-stack">
      <Field label={`Token address on ${chainName(d.l1ChainId)}`} hint="Paste the token’s contract address. We only allow tokens that use the official bridge’s checked gateways.">
        {(c) => <input {...c} className="om-input" value={token} onChange={(e) => (setToken(e.target.value), setQuote(null))} spellCheck={false} placeholder="0x…" />}
      </Field>
      {tokenOk ? (
        <p className="om-micro w-row">
          {meta.data ? <TokenChip asset={{ chainId: d.l1ChainId, address: token.trim().toLowerCase(), symbol: meta.data.symbol ?? null }} size={20} tag>{meta.data.symbol ?? '(no symbol)'}</TokenChip> : null}
          {meta.data ? `${meta.data.decimals ?? '?'} decimals${meta.data.issues.length ? ` · ${meta.data.issues.join('; ')}` : ''}` : meta.error ? 'Could not read this token.' : 'Reading token…'}
        </p>
      ) : null}
      <AmountInput label={`Amount${meta.data?.symbol ? ` (${meta.data.symbol})` : ''}`} value={text} onChange={(t, p) => (setText(t), setParsed(p), setQuote(null))} decimals={decimals ?? 18} symbol={meta.data?.symbol ?? ''} />
      <Field label={`Recipient on ${chainName(d.l2ChainId)}`} hint="Your own address unless you change it. Any unused fee is refunded here on Robinhood Chain.">
        {(c) => <input {...c} className="om-input" value={recipient} placeholder={v.account ?? '0x…'} onChange={(e) => (setRecipient(e.target.value), setQuote(null))} spellCheck={false} />}
      </Field>
      {err ? <Note k="Please check" tone="warn">{err}</Note> : null}
      {quote ? (
        <Receipt title={`Deposit quote · ${quote.symbol}`} pending stamp={<Stamp kind="pending" size="sm" detail="not approved yet" />}>
          <RuledList dense>
            <Row label="Gateway" value={`${quote.q.gatewayKind} · ${shortHex(quote.q.gateway, 6)}`} hint=" · checked official gateway" />
            <Row label={`Token on ${chainName(d.l1ChainId)}`} value={<><TokenChip asset={{ chainId: d.l1ChainId, address: token.trim().toLowerCase(), symbol: quote.symbol }} size={18} /> · {token.trim()}</>} />
            <Row label={`Token on ${chainName(d.l2ChainId)}`} value={quote.q.l2Token} />
            <Row label="Submission fee (max)" value={`${f(quote.q.fees.maxSubmissionCost)} ETH`} hint={` · estimate ${f(quote.q.raw.submissionFee)} +300%`} />
            <Row label="L2 execution (max)" value={`${quote.q.fees.gasLimit.toString()} gas × ${f(quote.q.fees.maxFeePerGas, 9, 4)} gwei`} hint={` · estimate ${quote.q.raw.gasLimit} gas, ${f(quote.q.raw.l2GasPrice, 9, 4)} gwei`} />
            <Row label="ETH sent with the deposit" value={`${f(quote.q.value)} ETH`} hint=" · unused part refunded on Robinhood Chain to the recipient" />
            <Row label="Permission to spend needed" value={quote.q.allowance >= quote.amount ? 'No (already allowed)' : 'Yes, for exactly this amount'} />
            <Row label="Read at" value={`${chainName(d.l1ChainId)} block ${quote.q.l1Block}`} hint={` · ${quote.q.providers.l1} + ${quote.q.providers.l2}`} />
          </RuledList>
          <div className="w-row">
            <Button
              variant="ink"
              arrow
              onClick={() => {
                const omega = omegaBridgeFee(fees.data, d.l1ChainId);
                const steps = planErc20Deposit(d, v.account!, quote.to, quote.amount, quote.q, Date.now(), omega);
                const feeLine = omegaFeeText(fees.data, d.l1ChainId, 'BRIDGE_OFFICIAL', quote.amount, (x) => `${f(x, quote.decimals)} ${quote.symbol}`);
                const amt = `${f(quote.amount, quote.decimals)} ${quote.symbol}`;
                setBuilt({
                  steps,
                  jobIds: openSteps(steps, `${amt} → ${chainName(d.l2ChainId)}`, v.env),
                  after: (h, s) => (s.id === 'deposit_erc20' ? track(trackedDeposits, h) : undefined),
                  values: (s) => ({
                    origin: 'Omega web (this page)',
                    account: v.account ?? '',
                    chain: s.id === 'approve' ? `${chainName(d.l1ChainId)} ${d.l1ChainId}` : `${chainName(d.l1ChainId)} ${d.l1ChainId} → ${chainName(d.l2ChainId)} ${d.l2ChainId}`,
                    recipient: s.id === 'approve' ? `Who may spend: ${s.material.recipient} (${s.material.recipient === quote.q.gateway.toLowerCase() ? `official ${quote.q.gatewayKind} gateway` : 'Omega official-bridge contract'})` : s.id === 'omega_fee' ? `Omega fee address ${s.material.recipient}` : `${quote.to} on ${chainName(d.l2ChainId)}`,
                    amount: s.id === 'approve' ? `Permission for exactly ${amt}` : amt,
                    balanceChange: s.id === 'approve' ? [] : [{ label: `− ${chainName(d.l1ChainId)}`, value: `${amt} + ${f(quote.q.value)} ETH fees` }, { label: `+ ${chainName(d.l2ChainId)}`, value: `${amt} in about 10 minutes` }],
                    permissions: s.id === 'approve' ? [`${quote.symbol} allowance for the canonical gateway: exactly ${amt}`] : [],
                    feeProvider: s.id === 'approve' ? 'None' : `${f(quote.q.value)} ETH max retryable fees (excess refunded on L2)`,
                    feeNetwork: `${chainName(d.l1ChainId)} gas for this transaction, set by your wallet`,
                    feeOmega: s.id === 'approve' ? 'None for this step' : feeLine,
                    slippage: 'Not applicable',
                    minReceived: s.id === 'approve' || s.id === 'omega_fee' ? 'Not applicable' : `${f(omega ? wrapperFee(quote.amount, omega.bps).net : quote.amount, quote.decimals)} ${quote.symbol}`,
                    expiresAt: quote.q.observedAt + 10 * 60_000,
                  }),
                });
              }}
            >
              Build and review
            </Button>
          </div>
        </Receipt>
      ) : null}
      <div>
        <Button variant="outline" onClick={() => void getQuote()} disabled={busy}>
          {busy ? 'Estimating…' : 'Estimate fees'}
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ withdraw
function Withdraw({ d }: { d: CanonicalBridgeDeployment }) {
  const v = useView();
  const fees = useFeeTable(d.l2ChainId);
  const holdings = useWalletHoldings(d.l2ChainId, v.account);
  const bal = holdings.data?.find((h) => h.assetId === `${d.l2ChainId}:native`)?.raw;
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [recipient, setRecipient] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const dest = (recipient.trim() || v.account || '') as `0x${string}`;
  return (
    <Section n="02" title={`Move ETH to ${chainName(d.l1ChainId)}`} aside={<span className="om-micro" title="ArbSys 0x…64 · withdrawEth">official bridge · takes about a week</span>}>
      {built ? (
        <StepsReview built={built} onClose={() => setBuilt(null)} />
      ) : (
        <form
          className="w-stack"
          onSubmit={(e) => {
            e.preventDefault();
            setErr(null);
            if (!v.account) return setErr('Connect your wallet first.');
            const bad = customRecipientError(recipient, v.account);
            if (bad) return setErr(bad);
            if (!/^0x[0-9a-fA-F]{40}$/.test(dest)) return setErr('The recipient should be an address starting with 0x.');
            if (!parsed.raw || parsed.error) return setErr('Enter a valid amount.');
            const omega = omegaBridgeFee(fees.data, d.l2ChainId);
            const step = planWithdrawEth(d, v.account, dest, parsed.raw, Date.now(), omega);
            const amount = parsed.raw;
            const net = omega ? wrapperFee(amount, omega.bps).net : amount;
            setBuilt({
              steps: [step],
              jobIds: openSteps([step], `${f(amount)} ETH → ${shortHex(dest, 4)} on ${chainName(d.l1ChainId)}`, v.env),
              after: (h) => track(trackedWithdrawals, h),
              values: () => ({
                origin: 'Omega web (this page)',
                account: v.account ?? '',
                chain: `${chainName(d.l2ChainId)} ${d.l2ChainId} → ${chainName(d.l1ChainId)} ${d.l1ChainId}`,
                recipient: `${dest} on ${chainName(d.l1ChainId)}`,
                amount: `${f(amount)} ETH`,
                balanceChange: [
                  { label: `− ${chainName(d.l2ChainId)}`, value: `${f(amount)} ETH now` },
                  { label: `+ ${chainName(d.l1ChainId)}`, value: `after ${challengeText(d)} and your claim` },
                ],
                permissions: [],
                feeProvider: '0 (official bridge)',
                feeNetwork: `${chainName(d.l2ChainId)} gas now + ${chainName(d.l1ChainId)} gas for the claim later`,
                feeOmega: omegaFeeText(fees.data, d.l2ChainId, 'BRIDGE_OFFICIAL', amount, (x) => `${f(x)} ETH`),
                slippage: 'Not applicable',
                minReceived: `${f(net)} ETH`,
                expiresAt: Date.now() + 10 * 60_000,
              }),
            });
          }}
        >
          <AmountInput label="Amount (ETH)" value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={18} symbol="ETH" {...(bal !== undefined ? { balance: bal } : {})} gasReserve={DEFAULT_GAS_RESERVE} isNativeGasAsset />
          <Field label={`Recipient on ${chainName(d.l1ChainId)}`} hint="Your same address unless you change it. Check it carefully: a mistake can’t be undone.">
            {(c) => <input {...c} className="om-input" value={recipient} placeholder={v.account ?? '0x…'} onChange={(e) => setRecipient(e.target.value)} spellCheck={false} />}
          </Field>
          {err ? <Note k="Please check" tone="warn">{err}</Note> : null}
          <div>
            <Button type="submit" variant="ink" arrow>
              Build and review
            </Button>
          </div>
          <Note k="How long it takes">
            Your money waits in a safety period first: {challengeText(d)}. After that, you collect it with one more approval on {chainName(d.l1ChainId)}. Omega prepares that step for you in “Track your transfers” below.
          </Note>
        </form>
      )}
      <details>
        <summary className="om-micro">Good to know</summary>
        <ul className="w-doc">
          {CANONICAL_BRIDGE_INFO.limitations.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </details>
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ track
function Track({ d }: { d: CanonicalBridgeDeployment }) {
  const [tab, setTab] = useState<'w' | 'd'>('w');
  return (
    <Section n="03" title="Track your transfers">
      <Tabs label="Tracked transfers" items={[{ id: 'w', label: 'Money out' }, { id: 'd', label: 'Money in' }]} value={tab} onChange={(x) => setTab(x as 'w' | 'd')} numbered={false}>
        {tab === 'w' ? <TrackList d={d} store={trackedWithdrawals} label={`Transaction ID of money sent out (on ${chainName(d.l2ChainId)})`} empty="Paste a transaction ID. We’ll say when it’s ready to collect." Row={WithdrawalRow} /> : <TrackList d={d} store={trackedDeposits} label={`Transaction ID of money sent in (on ${chainName(d.l1ChainId)})`} empty="Paste a transaction ID. We’ll say when it has arrived." Row={DepositRow} />}
      </Tabs>
      {tab === 'w' ? (
        <details>
          <summary className="om-micro">How collecting works (step by step)</summary>
          <ol className="w-steps">
            {claimSteps(d).map((s, i) => (
              <li key={i} className="w-step is-todo">
                <span className="w-step__n">{i + 1}</span>
                <p className="w-step__d">{s}</p>
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </Section>
  );
}

function TrackList({ d, store, label, empty, Row: RowC }: { d: CanonicalBridgeDeployment; store: typeof trackedWithdrawals; label: string; empty: string; Row: (p: { d: CanonicalBridgeDeployment; hash: `0x${string}`; onRemove: () => void }) => ReactElement }) {
  const list = useStore(store);
  const [hash, setHash] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="w-stack">
      <form
        className="w-row"
        onSubmit={(e) => {
          e.preventDefault();
          const h = hash.trim().toLowerCase();
          if (!/^0x[0-9a-f]{64}$/.test(h)) return setErr('A transaction ID starts with 0x and is 66 characters long.');
          setErr(null);
          track(store, h);
          setHash('');
        }}
      >
        <Field label={label} {...(err ? { error: err } : {})}>
          {(c) => <input {...c} className="om-input" value={hash} onChange={(e) => setHash(e.target.value)} spellCheck={false} />}
        </Field>
        <Button type="submit" variant="outline" size="sm">
          Track
        </Button>
      </form>
      {list.length === 0 ? <p className="w-fresh">{empty}</p> : list.map((h) => <RowC key={h} d={d} hash={h as `0x${string}`} onRemove={() => store.set((all) => all.filter((x) => x !== h))} />)}
    </div>
  );
}

const W_STAMP: Record<WithdrawalClaimState['kind'], string> = { not_found: 'not found', pending: 'pending', reverted: 'reverted', no_withdrawal: 'not a withdrawal', waiting: 'challenge period', claimable: 'claim ready', claimed: 'claimed' };

function WithdrawalRow({ d, hash, onRemove }: { d: CanonicalBridgeDeployment; hash: `0x${string}`; onRemove: () => void }) {
  const v = useView();
  const [built, setBuilt] = useState<Built | null>(null);
  const q = useQuery<WithdrawalClaimObservation & { omegaToken?: { symbol: string; decimals: number } }>(`bridge:claim:${d.l2ChainId}:${hash}`, async () => {
    const o = await observeWithdrawalClaim(readClient(d.l1ChainId), readClient(d.l2ChainId), d.l2ChainId, hash);
    // Through Omega's official-bridge contract with a token: read its symbol and decimals to show the amounts.
    const tokenAddr = o.viaOmega && !/^0x0{40}$/i.test(o.viaOmega.l2Token) ? o.viaOmega.l2Token : null;
    const omegaToken = tokenAddr ? await readErc20Metadata(readClient(d.l2ChainId), tokenAddr).then((m) => (m.decimals === null ? undefined : { symbol: m.symbol ?? shortHex(tokenAddr), decimals: m.decimals })).catch(() => undefined) : undefined;
    return { data: { ...o, ...(omegaToken ? { omegaToken } : {}) }, source: `${o.providers.l2} + ${o.providers.l1}`, ...(o.l2Block !== undefined ? { block: o.l2Block } : {}) };
  }, { refetchMs: 60_000, timeoutMs: 45_000 });
  const url = explorerTxUrl(d.l2ChainId, hash);
  const first = q.data?.states[0];
  return (
    <Receipt title={`Withdrawal · ${shortHex(hash)}`} pending={first?.kind !== 'claimed'} stamp={first ? <Stamp kind={first.kind === 'claimed' ? 'final' : first.kind === 'reverted' || first.kind === 'not_found' || first.kind === 'no_withdrawal' ? 'unknown' : 'pending'} size="sm" detail={W_STAMP[first.kind]} /> : undefined}>
      <QueryView q={q} label="withdrawal status">
        {(o) => (
          <>
            {o.states.map((s, i) => (
              <div key={i} className="w-stack" data-testid="withdrawal-state">
                <p>{claimText(d, s)}</p>
                {'message' in s ? (
                  <RuledList dense>
                    {o.viaOmega ? (
                      <>
                        <Row label="You sent" value={omegaAmount(o.viaOmega.grossAmount, o.viaOmega.l2Token, o.omegaToken)} />
                        <Row label="Omega fee" value={omegaAmount(o.viaOmega.omegaFee, o.viaOmega.l2Token, o.omegaToken)} hint=" · taken by Omega’s official-bridge contract when you sent it" />
                        <Row label={`Crosses to ${chainName(d.l1ChainId)}`} value={omegaAmount(o.viaOmega.bridgedAmount, o.viaOmega.l2Token, o.omegaToken)} className="om-row--strong" />
                      </>
                    ) : (
                      <Row label="Amount" value={`${f(s.message.callvalue)} ETH`} hint={s.message.data !== '0x' ? ' · plus a token message (gateway)' : ''} />
                    )}
                    <Row label={`To (${chainName(d.l1ChainId)})`} value={s.message.destination} />
                    <Row label="Outbox index" value={s.message.position.toString()} />
                    {s.kind === 'waiting' ? <Row label="Confirmed up to index" value={s.confirmed ? `${(s.confirmed.sendCount - 1n).toString()} (L1 block ${s.confirmed.l1Block})` : 'not found in the recent log window'} /> : null}
                    {s.kind === 'waiting' ? <Row label="Earliest claim (estimate)" value={s.etaSeconds > 0 ? fmtDate(o.observedAt + s.etaSeconds * 1000) : 'any time now (next assertion confirmation)'} hint={` · ${chainName(d.l1ChainId)} block ≈ ${s.etaL1Block}`} /> : null}
                  </RuledList>
                ) : null}
                {s.kind === 'claimable' && !built ? (
                  <div>
                    <Button
                      variant="ink"
                      arrow
                      onClick={() => {
                        if (!v.account) return;
                        const step = planClaim(d, v.account, s.call, s.message);
                        setBuilt({
                          steps: [step],
                          jobIds: openSteps([step], `Claim ${f(s.message.callvalue)} ETH on ${chainName(d.l1ChainId)}`, v.env),
                          values: () => ({
                            origin: 'Omega web (this page)',
                            account: v.account ?? '',
                            chain: `${chainName(d.l1ChainId)} ${d.l1ChainId}`,
                            recipient: `${s.message.destination} (withdrawal recipient)`,
                            amount: `${f(s.message.callvalue)} ETH`,
                            balanceChange: [{ label: `+ ${s.message.destination.slice(0, 8)}… on ${chainName(d.l1ChainId)}`, value: `${f(s.message.callvalue)} ETH` }],
                            permissions: [],
                            feeProvider: '0 (official bridge)',
                            feeNetwork: `${chainName(d.l1ChainId)} gas, set by your wallet`,
                            feeOmega: 'None (collecting and redeeming have no Omega fee)',
                            slippage: 'Not applicable',
                            minReceived: `${f(s.message.callvalue)} ETH`,
                            expiresAt: Date.now() + 10 * 60_000,
                          }),
                        });
                      }}
                      disabled={!v.account}
                    >
                      Review and collect
                    </Button>
                    {!v.account ? <span className="om-micro"> Connect a wallet to collect (any account can pay the fee).</span> : null}
                  </div>
                ) : null}
              </div>
            ))}
            {built ? <StepsReview built={built} onClose={() => setBuilt(null)} /> : null}
            <p className="w-row">
              {url ? <ExtLink href={url}>Explorer</ExtLink> : null}
              <button type="button" className="om-linkbtn" onClick={onRemove}>
                Stop tracking
              </button>
            </p>
          </>
        )}
      </QueryView>
    </Receipt>
  );
}

/** An amount of a withdrawal through Omega: ETH, a token with known decimals, or base units with the token address. */
function omegaAmount(raw: bigint, l2Token: string, meta?: { symbol: string; decimals: number }): string {
  if (/^0x0{40}$/i.test(l2Token)) return `${f(raw)} ETH`;
  return meta ? `${f(raw, meta.decimals)} ${meta.symbol}` : `${raw} base units of ${shortHex(l2Token)}`;
}

function claimText(d: CanonicalBridgeDeployment, s: WithdrawalClaimState): string {
  switch (s.kind) {
    case 'not_found':
      return `No transaction with this hash on ${chainName(d.l2ChainId)}.`;
    case 'pending':
      return 'Sent, waiting to confirm.';
    case 'reverted':
      return 'This transaction failed. There is nothing to collect.';
    case 'no_withdrawal':
      return 'This transaction didn’t send any money to Ethereum. (No L2ToL1Tx event.)';
    case 'waiting':
      return `Not ready to collect yet. It’s still in the safety period: ${challengeText(d)}.`;
    case 'claimable':
      return `Ready to collect on ${chainName(d.l1ChainId)}. We built and checked the proof (outbox proof against the Outbox root).`;
    case 'claimed':
      return `Already collected on ${chainName(d.l1ChainId)}. (Outbox.isSpent is true.)`;
  }
}

function DepositRow({ d, hash, onRemove }: { d: CanonicalBridgeDeployment; hash: `0x${string}`; onRemove: () => void }) {
  const v = useView();
  const [built, setBuilt] = useState<Built | null>(null);
  const q = useQuery<DepositObservation>(`bridge:deposit:${d.l2ChainId}:${hash}`, async () => {
    const o = await observeDeposit(readClient(d.l1ChainId), readClient(d.l2ChainId), d.l2ChainId, hash);
    return { data: o, source: `${o.providers.l1} + ${o.providers.l2}`, ...(o.l1Block !== undefined ? { block: o.l1Block } : {}) };
  }, { refetchMs: 60_000, timeoutMs: 45_000 });
  const url = explorerTxUrl(d.l1ChainId, hash);
  const done = q.data?.status === 'ok' && q.data.items.every((i) => (i.kind === 'eth' ? i.credited === true : i.state === 'redeemed'));
  const summary = useMemo(() => (q.data ? (q.data.status !== 'ok' ? q.data.status.replace(/_/g, ' ') : done ? 'arrived' : 'in progress') : undefined), [q.data, done]);
  return (
    <Receipt title={`Deposit · ${shortHex(hash)}`} pending={!done} stamp={summary ? <Stamp kind={done ? 'final' : q.data?.status === 'ok' || q.data?.status === 'pending' ? 'pending' : 'unknown'} size="sm" detail={summary} /> : undefined}>
      <QueryView q={q} label="deposit status">
        {(o) => (
          <>
            {o.status === 'not_found' ? <p>No transaction with this hash on {chainName(d.l1ChainId)}.</p> : null}
            {o.status === 'pending' ? <p>Sent on {chainName(d.l1ChainId)}, waiting to confirm.</p> : null}
            {o.status === 'reverted' ? <p>This transaction failed on {chainName(d.l1ChainId)}. No money was moved.</p> : null}
            {o.status === 'no_messages' ? <p>This transaction didn’t send any money to Robinhood Chain. (No Delayed Inbox message.)</p> : null}
            {o.items.map((it) =>
              it.kind === 'eth' ? (
                <RuledList dense key={`e${it.message.messageNumber}`}>
                  <Row label="ETH deposit" value={`${f(it.value)} ETH → ${it.to}`} />
                  <Row label={`${chainName(d.l2ChainId)} transaction`} value={it.l2TxHash} />
                  <Row label="State" value={it.credited === true ? 'Arrived' : it.credited === false ? 'Failed on Robinhood Chain' : 'Not arrived yet (usually about 10 minutes)'} />
                </RuledList>
              ) : (
                <div key={`r${it.message.messageNumber}`} className="w-stack">
                  <RuledList dense>
                    <Row label="Delivery ticket (retryable)" value={it.ticketId} />
                    <Row label="Delivered to (contract on Robinhood Chain)" value={it.params.to} />
                    <Row label="State" value={RETRYABLE_TEXT[it.state]} />
                    {it.timeout !== undefined ? <Row label="Expires" value={fmtDate(Number(it.timeout) * 1000)} /> : null}
                    {it.autoRedeemTx ? <Row label="Automatic delivery transaction" value={it.autoRedeemTx} /> : null}
                  </RuledList>
                  {it.state === 'redeem_needed' && it.redeemCall && !built ? (
                    <div>
                      <Button
                        variant="ink"
                        arrow
                        disabled={!v.account}
                        onClick={() => {
                          if (!v.account || !it.redeemCall) return;
                          const step = planRedeem(d, v.account, it.redeemCall, it.ticketId);
                          setBuilt({
                            steps: [step],
                            jobIds: openSteps([step], `Finish delivery ${shortHex(it.ticketId)}`, v.env),
                            values: () => ({
                              origin: 'Omega web (this page)',
                              account: v.account ?? '',
                              chain: `${chainName(d.l2ChainId)} ${d.l2ChainId}`,
                              recipient: `${it.params.to} (where your deposit is delivered)`,
                              amount: 'No extra money; finishes delivering your deposit',
                              balanceChange: [],
                              permissions: [],
                              feeProvider: '0',
                              feeNetwork: `${chainName(d.l2ChainId)} network fee, shown in your wallet`,
                              feeOmega: 'None (collecting and redeeming have no Omega fee)',
                              slippage: 'Not applicable',
                              minReceived: 'Not applicable',
                              expiresAt: Date.now() + 10 * 60_000,
                            }),
                          });
                        }}
                      >
                        Finish delivery
                      </Button>
                    </div>
                  ) : null}
                </div>
              ),
            )}
            {built ? <StepsReview built={built} onClose={() => setBuilt(null)} /> : null}
            <p className="w-row">
              {url ? <ExtLink href={url}>Explorer</ExtLink> : null}
              <button type="button" className="om-linkbtn" onClick={onRemove}>
                Stop tracking
              </button>
            </p>
          </>
        )}
      </QueryView>
    </Receipt>
  );
}

