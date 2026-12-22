import { useEffect, useMemo, useRef, useState } from 'react';
import { AmountInput, Button, type AmountParse } from '@omega/design';
import { getAddress } from 'viem';
import { explorerTxUrl, shortAddress } from '@omega/chain';
import { assetId, formatUnits, type Asset } from '@omega/domain';
import { PageHeader, Note, ExtLink } from '../app/ui.tsx';
import { useView, useJobs } from '../app/hooks.ts';
import { useWalletHoldings } from '../data/hooks.ts';
import { otherChainClient, readClient } from '../data/clients.ts';
import { useDebounced } from '../lib/useDebounced.ts';
import { tokensFor, tokenById } from '../flows/tokens.ts';
import { BASE, capabilityCell, cellUsable } from '@omega/domain';
import { BUILD, VIEW_NETWORK, isRemoteView, nextViewsFor, viewOfChain, webCellUsable, type NetworkView } from '../flows/multichain.ts';
import { checkRecipient, checkRecipientSync, planSend, sendFee, type RecipientCheck, type SendPlan } from '../flows/send.ts';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { AnyTokenField } from '../components/AnyTokenField.tsx';
import { AutoSend } from '../components/AutoSend.tsx';
import { WalletCta } from '../components/OmegaWallet.tsx';
import { DEFAULT_GAS_RESERVE } from '../flows/amountInput.ts';
import { NetworkSwitch, NotOnNetwork, multichainOffered, useNetworkView } from '../components/Networks.tsx';

const fmt = (raw: bigint, d: number) => formatUnits(raw, d, { fixedDecimals: Math.min(d, 8) });

/**
 * Send: Robinhood Chain or, where this build offers it, Base, and the next networks (Arbitrum One, OP Mainnet,
 * Ethereum) where their send cell is usable in this build. The same form, checks and wallet step on every network.
 */
export default function Send() {
  const v = useView();
  const saved = useNetworkView();
  const views: NetworkView[] = ['robinhood', 'base', ...nextViewsFor('send')];
  const [pick, setPick] = useState<NetworkView>(views.includes(saved) ? saved : 'robinhood');
  if (!multichainOffered()) return <ChainSend chainId={4663} />;
  const net = isRemoteView(pick) ? VIEW_NETWORK[pick] : null;
  return (
    <>
      <div className="w-page">
        <NetworkSwitch views={views} value={pick} onChange={(x) => setPick(views.includes(x) ? x : 'robinhood')} label="Network to send on" />
      </div>
      {pick === 'base' && baseSendUsable() ? (
        <ChainSend chainId={BASE.chainId} key="base" />
      ) : pick === 'base' ? (
        <div className="w-page">
          <PageHeader kicker="Move · Base" title="Send" />
          <NotOnNetwork network={BASE} op="send" />
        </div>
      ) : net && webCellUsable(net.chainId, 'send') ? (
        <ChainSend chainId={net.chainId} key={pick} />
      ) : (
        <ChainSend chainId={4663} key="robinhood" />
      )}
    </>
  );
}

/** Base sends are offered when the capability cell is usable in this build. */
const baseSendUsable = () => cellUsable(capabilityCell('web', BASE, 'send'), BUILD);

/** Send on one network: one simple form (token, address, amount) → checks → your wallet → confirmed. No review screen (owner 2026-12-17). */
function ChainSend({ chainId: CHAIN }: { chainId: number }) {
  const v = useView();
  const remoteName = CHAIN === BASE.chainId ? BASE.name : viewOfChain(CHAIN) ? VIEW_NETWORK[viewOfChain(CHAIN)!].name : null;
  const all = useJobs();
  const me = v.accountSource === 'wallet' ? v.account : null;
  const [tokId, setTokId] = useState(`${CHAIN}:native`);
  const [extra, setExtra] = useState<Asset[]>([]);
  const tokens = useMemo(() => [...tokensFor(CHAIN), ...extra], [extra, CHAIN]);
  const token = tokenById(tokId, tokens) as Asset | undefined;
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [check, setCheck] = useState<RecipientCheck>({ level: 'empty', text: '' });
  const [warnAck, setWarnAck] = useState(false);
  const [plan, setPlan] = useState<(SendPlan & { jobId: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const holdings = useWalletHoldings(CHAIN, v.account);
  const bal = (a: Asset) => holdings.data?.find((h) => h.assetId === (a.address === 'native' ? `${CHAIN}:native` : `${CHAIN}:${String(a.address).toLowerCase()}`))?.raw;
  const nativeBal = holdings.data?.find((h) => h.assetId === `${CHAIN}:native`)?.raw;

  // Recipient: format/look-alike checks at once, the "is it a contract?" read after a short pause.
  const debTo = useDebounced(to, 250);
  useEffect(() => {
    setWarnAck(false);
    const sync = checkRecipientSync(to, me, token);
    setCheck(sync);
  }, [to, me, token]);
  useEffect(() => {
    let off = false;
    if (checkRecipientSync(debTo, me, token).level === 'ok' || checkRecipientSync(debTo, me, token).level === 'warn') {
      void checkRecipient(readClient(CHAIN), debTo, me, token, otherChainClient).then((c) => !off && setCheck(c));
    }
    return () => {
      off = true;
    };
  }, [debTo, me, token]);

  const job = plan ? all.find((j) => j.job.id === plan.jobId) : undefined;
  const sent = !!job && job.job.state !== 'review' && job.job.state !== 'rejected';

  const reset = () => {
    if (plan && job?.job.state === 'review') {
      try {
        jobs().remove(plan.jobId);
      } catch {
        /* moved on */
      }
    }
    setPlan(null);
    setErr(null);
  };
  // Editing the form closes an unsent review.
  useEffect(() => {
    if (plan && !sent) reset();
    else if (plan && job && (job.job.state === 'confirming' || job.job.state === 'finalized' || job.job.state === 'failed')) setPlan(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokId, to, text]);

  const amountOk = parsed.raw !== null && parsed.raw > 0n && !parsed.error;
  const why: string | null = !me
    ? v.accountSource === 'watched' ? 'You’re only watching this address. Connect your wallet to send.' : 'Connect your wallet to send.'
    : check.level === 'empty'
      ? 'Enter who you’re sending to.'
      : check.level === 'invalid' || check.level === 'block'
        ? check.text
        : !text.trim()
          ? 'Enter an amount.'
          : parsed.error === 'exceeds_balance'
            ? `Not enough ${token?.symbol ?? ''}.`
            : parsed.error === 'insufficient_gas'
              ? 'Keep a little ETH for the network fee.'
              : !amountOk
                ? 'Check the amount.'
                : check.level === 'warn' && !warnAck
                  ? 'Tick the box under the address to continue.'
                  : v.env !== 'mainnet'
                    ? 'Switch to Mainnet in Settings to send.'
                    : null;

  const review = async () => {
    if (why || !token || !me || !check.address || parsed.raw === null) return;
    setErr(null);
    setBusy(true);
    try {
      const p = planSend(CHAIN, me, token, check.address, parsed.raw, Date.now());
      const rc = readClient(CHAIN);
      // The network fee must be payable on top (ETH sends: on top of the amount).
      const fee = await sendFee(rc, me, p.tx).catch((e: Error) => {
        throw new Error(/insufficient|exceeds|balance/i.test(e.message) ? `Not enough ${token.symbol} for this.` : `This send would fail: ${e.message.split('\n')[0]!.slice(0, 140)}`);
      });
      if (nativeBal !== undefined && nativeBal < fee + (token.address === 'native' ? parsed.raw : 0n)) throw new Error('Not enough ETH to pay the network fee.');
      const block = await rc.client.getBlockNumber();
      const rec = openReview(jobs(), { kind: 'transfer', material: p.material, meta: { title: `Send ${token.symbol}`, route: '/send', summary: `${fmt(parsed.raw, token.decimals)} ${token.symbol} → ${shortAddress(check.address)}`, environment: v.env, tokens: [{ chainId: CHAIN, address: String(token.address).toLowerCase(), symbol: token.symbol.slice(0, 32) }] }, simulatedAtBlock: block });
      setPlan({ ...p, jobId: rec.job.id, feeMax: fee } as SendPlan & { jobId: string; feeMax: bigint });
      requestAnimationFrame(() => {
        const el = panel.current;
        if (!el) return;
        if (el.getBoundingClientRect().top > window.innerHeight * 0.6) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.focus({ preventScroll: true });
      });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const feeMax = (plan as (SendPlan & { feeMax?: bigint }) | null)?.feeMax;
  const done = job && (job.job.state === 'confirming' || job.job.state === 'finalized');
  const doneHash = job?.job.txHash;
  const doneUrl = done && doneHash ? explorerTxUrl(CHAIN, doneHash as `0x${string}`) : undefined;

  return (
    <div className="w-page sw-page">
      <PageHeader kicker={remoteName ? `Move · ${remoteName}` : 'Move'} title="Send" lede={remoteName ? `Send ETH or a token on ${remoteName} (chain ${CHAIN}). Sends are public on chain.` : 'Send ETH or a token to any address. Sends are public on chain.'} />
      <div className={`sw-grid${plan ? ' is-reviewing' : ''}`}>
        <section className="sw-card" aria-label="What you send">
          <div className="sw-side">
            <AnyTokenField label="Token" tokens={tokens} value={tokId} onChange={(a) => (setExtra((x) => (tokens.some((t) => assetId(t) === assetId(a)) ? x : [...x, a])), setTokId(assetId(a)))} chainId={CHAIN} balanceOf={bal} testId="send-token" />
            <AmountInput
              label={`Amount (${token?.symbol ?? ''})`}
              value={text}
              onChange={(t, p) => {
                setText(t);
                setParsed(p);
              }}
              decimals={token?.decimals ?? 18}
              symbol={token?.symbol ?? ''}
              {...(token && bal(token) !== undefined ? { balance: bal(token)! } : {})}
              gasReserve={DEFAULT_GAS_RESERVE}
              isNativeGasAsset={token?.address === 'native'}
              className="sw-amount"
            />
          </div>
          <div className="sd-to">
            <label htmlFor="send-to" className="sd-to__k">
              To
            </label>
            <input
              id="send-to"
              className={`om-input sd-to__in is-${check.level}`}
              placeholder="Paste an address (0x…)"
              autoComplete="off"
              spellCheck={false}
              value={to}
              onChange={(e) => setTo(e.target.value)}
              aria-describedby="send-to-check"
              aria-invalid={check.level === 'invalid' || check.level === 'block'}
              data-testid="send-to"
            />
            <p id="send-to-check" className={`sd-check is-${check.level}`} data-testid="send-to-check" data-level={check.level} aria-live="polite">
              {check.level === 'empty' ? '' : check.text}
            </p>
            {check.level === 'warn' ? (
              <label className="w-check sd-ack">
                <input type="checkbox" checked={warnAck} onChange={(e) => setWarnAck(e.target.checked)} data-testid="send-warn-ack" />
                <span>I checked it. Send to this address.</span>
              </label>
            ) : null}
          </div>
          {!plan ? (
            <div className="sw-cta">
              {!me && v.accountSource !== 'watched' ? (
                <WalletCta action="send" />
              ) : (
                <Button variant="ink" arrow disabled={!!why || busy} busy={busy} onClick={() => void review()} data-testid="send-review">
                  Send
                </Button>
              )}
              {why && me && (to || text) ? <p className="w-fresh sw-cta__why" data-testid="send-why">{why}</p> : null}
              {err ? <Note k="Can’t send" tone="warn">{err}</Note> : null}
            </div>
          ) : null}
        </section>

        <section className={`sw-panel${plan ? ' is-review' : ''}`} ref={panel} tabIndex={-1} aria-label="Sending" hidden={!plan}>
          {plan && token ? (
            <div className="sw-review" data-testid="send-review-panel">
              <header className="sw-review__h">
                <h2 className="sw-review__t">{done ? 'Sent' : 'Sending'}</h2>
                {done ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setPlan(null);
                      setText('');
                      setParsed({ raw: null, error: null });
                    }}
                    data-testid="send-again"
                  >
                    Send again
                  </Button>
                ) : null}
              </header>
              <p className="sw-rate" data-testid="send-run-summary">
                {fmt(parsed.raw ?? 0n, token.decimals)} {token.symbol} to {check.address ? shortAddress(getAddress(check.address)) : ''}
                {feeMax !== undefined ? <span className="w-fresh"> · network fee up to {fmt(feeMax, 18)} ETH</span> : null}
              </p>
              {done ? (
                <p className="w-fresh" data-testid="tx-confirmed">
                  Done. Your balances are updated.{doneUrl ? <> <ExtLink href={doneUrl}>View on explorer</ExtLink></> : null}
                </p>
              ) : (
                <AutoSend
                  key={plan.jobId}
                  jobId={plan.jobId}
                  kind="transfer"
                  step={plan}
                  onStopped={(m) => {
                    reset();
                    setErr(m);
                  }}
                />
              )}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
