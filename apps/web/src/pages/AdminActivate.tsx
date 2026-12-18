/**
 * Switch on routes on Omega's EARLIER swap adapters (not in the nav; linked from /admin/deploy). Omega swaps already run
 * through the OmegaSwapRouter (live, its venues set when it was deployed); these older adapters are optional and only
 * trade on venues that waited out a public 2-day period after being proposed. After that, ANY account may finish the switch-on
 * (`enableVenue` on the any-token swap contract, `enableRouter` on the first swap adapter): no role, no value, gas only.
 *
 * This page reads every proposal from the chain (events + live state, ../../../packages/chain/src/swapActivation.ts),
 * shows each one's opening time with a countdown on the chain's own clock, and sends the switch-on call from the
 * connected wallet (any wallet, the built-in Omega Wallet too) through the normal review (TxFlow). Each call is
 * dry-run first, so nobody is asked to sign one that would fail. Nothing is sent without the wallet asking.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@omega/design';
import { activationCall, explorerAddressUrl, formatActivationCountdown, formatCet, formatUtcSeconds, readSwapActivation, shortAddress, simulateActivation, type ActivationItem, type ActivationSnapshot } from '@omega/chain';
import type { Material } from '@omega/domain';
import { PageHeader, Section, Note, StateWord, ExtLink, Link } from '../app/ui.tsx';
import { useNow, useView } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { openReview } from '../flows/execute.ts';
import { txMaterial } from '../flows/vault.ts';
import type { BuiltTx } from '../flows/swap.ts';
import { jobs } from '../jobs/jobStore.ts';
import { TxFlow } from '../components/TxFlow.tsx';

const CHAIN = 4663;
const keyOf = (i: Pick<ActivationItem, 'contract' | 'target'>) => `${i.contract}:${i.target}`;

type Snap = ActivationSnapshot & { fetchedAt: number };

const STATE_WORD: Record<ActivationItem['state'], { label: 'Live' | 'Launching soon' | 'Coming soon'; detail: string }> = {
  on: { label: 'Live', detail: 'on' },
  ready: { label: 'Launching soon', detail: 'ready to switch on' },
  waiting: { label: 'Launching soon', detail: 'waiting' },
  withdrawn: { label: 'Coming soon', detail: 'no longer proposed' },
};

/** State on the chain's clock, moved forward with the local clock since the last read. */
function liveState(i: ActivationItem, chainNow: number): ActivationItem['state'] {
  return i.state === 'waiting' && chainNow >= i.eta ? 'ready' : i.state;
}

interface Open {
  item: ActivationItem;
  jobId: string;
  tx: BuiltTx;
  material: Material;
}

export default function AdminActivate() {
  const v = useView();
  const now = useNow(1000);
  const snap = useQuery<Snap>(`swap-activation:${CHAIN}`, async () => {
    const rc = readClient(CHAIN);
    const s = await readSwapActivation(rc);
    return { data: { ...s, fetchedAt: Date.now() }, source: rc.provider, block: s.block };
  }, { maxAgeMs: 10_000, timeoutMs: 60_000, slowMs: 6_000 });
  const [open, setOpen] = useState<Open | null>(null);
  const [queue, setQueue] = useState<ActivationItem[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ key: string; text: string } | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const refetch = snap.refetch;

  const s = snap.data;
  const chainNow = s ? s.chainTime + Math.max(0, Math.floor((now - s.fetchedAt) / 1000)) : Math.floor(now / 1000);
  const items = useMemo(() => (s?.items ?? []).map((i) => ({ ...i, state: liveState(i, chainNow) })), [s, chainNow]);
  const ready = items.filter((i) => i.state === 'ready');
  const counts = { on: items.filter((i) => i.state === 'on').length, ready: ready.length, waiting: items.filter((i) => i.state === 'waiting').length };
  const account = v.accountSource === 'wallet' ? v.account : null;

  // Re-read every 20 s, and right when a countdown reaches zero (the chain then says "ready").
  useEffect(() => {
    const id = setInterval(() => refetch(), 20_000);
    return () => clearInterval(id);
  }, [refetch]);
  const crossed = (s?.items ?? []).some((i) => i.state === 'waiting' && chainNow >= i.eta);
  useEffect(() => {
    if (crossed) refetch();
  }, [crossed, refetch]);

  /** Dry-run, then open the normal review for one switch-on call. */
  const start = async (item: ActivationItem) => {
    if (!account) return;
    const k = keyOf(item);
    setProblem(null);
    setBusy(k);
    try {
      const rc = readClient(CHAIN);
      const why = await simulateActivation(rc, item, account);
      if (why) {
        setProblem({ key: k, text: why });
        setQueue([]);
        refetch();
        return;
      }
      const c = activationCall(item);
      const tx: BuiltTx = { chainId: CHAIN, to: c.to, data: c.data, value: 0n };
      const material = txMaterial(account, tx, { recipient: c.to });
      const block = await rc.client.getBlockNumber();
      const fn = item.contract === 'universal' ? 'enableVenue' : 'enableRouter';
      const job = openReview(jobs(), { kind: 'transfer', material, meta: { title: `Switch on ${item.name}`, route: '/admin/activate', summary: `${fn}(${item.target})`, environment: v.env }, simulatedAtBlock: block });
      setOpen({ item, jobId: job.job.id, tx, material });
    } catch (e) {
      setProblem({ key: k, text: (e as Error).message.slice(0, 240) });
      setQueue([]);
    } finally {
      setBusy(null);
    }
  };

  // "Switch on all ready": one review at a time; the next opens once the previous one is confirmed on the chain.
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (open || busy || queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    const cur = items.find((i) => keyOf(i) === keyOf(next!));
    if (cur && cur.state === 'ready') void startRef.current(cur);
  }, [open, busy, queue, items]);

  const submitted = async (item: ActivationItem, hash: `0x${string}`) => {
    const k = keyOf(item);
    setBusy(k);
    try {
      const r = await readClient(CHAIN).client.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 1_000 });
      if (r.status !== 'success') {
        setProblem({ key: k, text: `The transaction ${shortAddress(hash)} failed on the chain. Nothing was switched on.` });
        setQueue([]);
      } else setDone((d) => [...d, k]);
    } catch (e) {
      setProblem({ key: k, text: `Sent ${shortAddress(hash)}, but it was not confirmed yet: ${(e as Error).message.slice(0, 160)}. Check Activity before trying again.` });
      setQueue([]);
    } finally {
      setOpen(null);
      setBusy(null);
      refetch();
    }
  };

  return (
    <div className="w-page" data-testid="activate-page">
      <PageHeader
        kicker="System · founder"
        title="Switch on swap routes"
        stamps={<StateWord label="Live" detail="Omega swaps" />}
        lede="Omega swaps are live through the Omega swap router. This page is only for the earlier swap adapters, which are optional: each route there opens after a public 2-day wait, then anyone can switch it on. It costs only network gas and moves no money."
        actions={
          <Link to="/admin/deploy" className="om-btn om-btn--quiet om-btn--sm">
            Deploy page
          </Link>
        }
      />
      <Section
        n="01"
        title="Routes waiting to be switched on"
        aside={
          s ? (
            <span className="om-micro" data-testid="activate-counts">
              {counts.on} on · {counts.ready} ready · {counts.waiting} waiting
            </span>
          ) : undefined
        }
      >
        <div className="w-stack">
          {snap.status === 'error' && !s ? <Note k="Can’t read" tone="warn">Could not read the swap contracts from the network: {snap.error}. Try again in a moment.</Note> : null}
          {!s ? <p className="w-fresh">{snap.slow ? 'Still reading the proposals from the chain…' : 'Reading the proposals from the chain…'}</p> : null}
          {s && items.length === 0 ? <Note k="Nothing proposed">No venue or router is waiting on Omega’s swap contracts.</Note> : null}
          {s && items.length > 0 ? (
            <>
              <p className="w-fresh" data-testid="activate-clock">
                Times use the chain’s clock: block {s.block.toString()} at {formatUtcSeconds(s.chainTime)}. The contract opens each route at the exact second shown, never earlier. Updated every 20 seconds.
              </p>
              <div className="w-row">
                <Button
                  variant="ink"
                  data-testid="activate-all"
                  disabled={!account || ready.length === 0 || !!open || !!busy || queue.length > 0}
                  onClick={() => {
                    setDone([]);
                    setQueue(ready);
                  }}
                >
                  {ready.length > 0 ? `Switch on all ready (${ready.length})` : 'Switch on all ready'}
                </Button>
                {queue.length > 0 ? (
                  <Button variant="quiet" onClick={() => setQueue([])}>
                    Stop after this one
                  </Button>
                ) : null}
              </div>
              {!account ? <Note k="Wallet">Connect any wallet to switch routes on (top right). Reading needs no wallet.</Note> : null}
              <ol className="w-actlist" aria-label="Proposed routes">
                {items.map((i) => {
                  const k = keyOf(i);
                  const word = STATE_WORD[i.state];
                  const left = i.eta - chainNow;
                  const url = explorerAddressUrl(CHAIN, i.target);
                  return (
                    <li key={k} className="w-actrow" data-testid={`act-${i.contract}-${i.target}`} data-state={i.state}>
                      <div className="w-actrow__main">
                        <p className="w-actrow__name">
                          <b>{i.name}</b> <StateWord label={word.label} detail={word.detail} />
                        </p>
                        <p className="om-micro">{i.opens}</p>
                        <p className="om-data om-micro" title={i.target}>
                          {i.contract === 'universal' ? 'Earlier swap adapter' : 'First swap adapter'} · {i.contract === 'universal' ? 'enableVenue' : 'enableRouter'}({url ? <ExtLink href={url}>{shortAddress(i.target)}</ExtLink> : shortAddress(i.target)})
                        </p>
                      </div>
                      <div className="w-actrow__time">
                        {i.state === 'on' ? (
                          <p>Switched on{done.includes(k) ? ' just now' : ''}.</p>
                        ) : i.state === 'withdrawn' ? (
                          <p>Cancelled or removed. Nothing to do.</p>
                        ) : (
                          <>
                            <p className="om-data" data-testid="act-eta">
                              {formatUtcSeconds(i.eta)}
                              <br />
                              {formatCet(i.eta)}
                            </p>
                            <p className="om-data" data-testid="act-countdown">
                              {i.state === 'waiting' ? `Opens in ${formatActivationCountdown(left)}` : 'Waiting period is over'}
                            </p>
                          </>
                        )}
                      </div>
                      <div className="w-actrow__act">
                        {i.state === 'ready' || i.state === 'waiting' ? (
                          <Button variant={i.state === 'ready' ? 'outline' : 'quiet'} data-testid="act-switch" disabled={i.state !== 'ready' || !account || !!open || !!busy || queue.length > 0} onClick={() => void start(i)}>
                            {busy === k ? 'Checking…' : i.state === 'ready' ? 'Switch on' : 'Not yet'}
                          </Button>
                        ) : null}
                      </div>
                      {problem?.key === k ? (
                        <Note k="Not sent" tone="warn">
                          {problem.text}
                        </Note>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </>
          ) : null}
        </div>
      </Section>
      {open ? (
        <Section n="02" title={`Review: switch on ${open.item.name}`} aside={queue.length > 0 ? <span className="om-micro">{queue.length} more after this one</span> : undefined}>
          <div className="w-stack" data-testid="activate-review">
            <TxFlow
              key={open.jobId}
              jobId={open.jobId}
              kind="activate"
              tx={open.tx}
              material={open.material}
              action={`Switch on ${open.item.name}`}
              values={{
                origin: 'Omega web (this page)',
                account: account ?? '',
                chain: `Robinhood Chain ${CHAIN}`,
                recipient: `${open.item.contract === 'universal' ? 'Earlier swap adapter' : 'First swap adapter'} ${open.item.adapter}`,
                amount: '0',
                balanceChange: [{ label: 'Gas only', value: 'no money moves' }],
                permissions: [],
                feeProvider: 'Not applicable',
                feeNetwork: 'Network gas',
                feeOmega: '0',
                slippage: 'Not applicable',
                minReceived: 'Not applicable',
                expiresAt: Date.now() + 10 * 60_000,
              }}
              onClose={() => (setOpen(null), setQueue([]))}
              onRejected={() => (setOpen(null), setQueue([]))}
              onSubmitted={(h) => void submitted(open.item, h)}
            >
              <Note k="What this does">
                Calls {open.item.contract === 'universal' ? 'enableVenue' : 'enableRouter'}({open.item.target}) on {open.item.adapter}. The contract checks that the public waiting period is over and then allows {open.item.name}. {open.item.opens}. Your wallet gets no role or permission from this.
              </Note>
            </TxFlow>
          </div>
        </Section>
      ) : null}
      <Section n={open ? '03' : '02'} title="Good to know">
        <ul className="w-stack om-micro">
          <li>The Swap page does not need anything here: Omega swaps already run through the Omega swap router.</li>
          <li>Switching on is one transaction per route, in any order.</li>
          <li>The Omega multisig can still switch a route off at any time. Switching off never needs a waiting period.</li>
        </ul>
      </Section>
    </div>
  );
}
