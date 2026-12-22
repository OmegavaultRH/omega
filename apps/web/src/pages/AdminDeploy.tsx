/**
 * Deploy (founder only, not in the nav; linked from /fees). The founder signs every deployment transaction in their
 * own browser wallet (MetaMask, Rabby, a hardware wallet behind them), one step at a time, on Robinhood Chain.
 *
 * The plan comes from contracts/script/deploy/plan.mjs (Foundry scripts run on a local fork). This page never asks for
 * a private key or recovery phrase, never sends anything without the wallet asking first, and uses no server: every
 * read goes through the connected wallet. Engine and checks: ../flows/deploy.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@omega/design';
import {
  buildDeploymentsFile,
  configAddressBook,
  displayLabels,
  fingerprintMatches,
  labelAddress,
  type AddressBook,
  type LabeledAddress,
  decodeStepCall,
  deploymentsFileName,
  deploymentsTsSource,
  deploySafeBatchJson,
  describeStep,
  finalRoleGrants,
  humanContractName,
  roleWarnings,
  sameAddress,
  validatePlan,
  ZERO_ADDRESS,
  type DeployPlan,
  type PlanPhase,
  type PlanProblem,
  type PlanStep,
  REMOTE_CHAINS,
} from '@omega/chain';
import { analyzeTransaction } from '@omega/security';
import { PageHeader, Section, Note, Link } from '../app/ui.tsx';
import { useWallet } from '../app/hooks.ts';
import { walletController } from '../state/app.ts';
import {
  allSteps,
  completedCount,
  confirmStep,
  errText,
  estimateStep,
  finalityOf,
  fmtEth,
  formatStepArg,
  isUserRejection,
  loadProgress,
  preflight,
  readChainState,
  recoverSigning,
  runVerification,
  saveProgress,
  sendRoleAction,
  sendStep,
  StopError,
  testOnlyMarkers,
  verifyPhaseCode,
  waitReceipt,
  type AbiParamLike,
  type ChainState,
  type CheckResult,
  type Finality,
  type Progress,
  type Rpc,
  deployChainName,
} from '../flows/deploy.ts';

function download(text: string, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const testOnly = (plan: DeployPlan) => testOnlyMarkers(plan);

/** A name the page did not derive itself: it comes from the plan file. */
function FromPlan() {
  return (
    <span className="om-micro w-dep-from-plan" data-testid="from-plan">
      from plan
    </span>
  );
}

/** Raw address, then its name and, for plan-file names, the "from plan" tag. */
function AddrName({ l }: { l: LabeledAddress }) {
  return (
    <>
      <mark className="w-dep-addr om-data">{l.address}</mark>
      {l.label ? <span className="w-fresh"> {l.label}</span> : null}
      {l.source === 'plan' ? (
        <>
          {' '}
          <FromPlan />
        </>
      ) : null}
    </>
  );
}

/**
 * Chains other than Robinhood Chain a deploy plan may target (each checked against its own chain id): Ethereum and
 * every remote chain (@omega/chain REMOTE_CHAINS: Base and the next networks), for every phase: the core
 * (--base / --remote), the privacy add-on and the agent wallet factories v1 and v2. The record goes to
 * contracts/deployments/<chainId>/<file> (deploymentsFileName).
 */
const REMOTE_PLAN_CHAINS: readonly number[] = [...new Set([1, ...REMOTE_CHAINS.map((c) => c.chainId)])];

export default function AdminDeploy() {
  const [plan, setPlan] = useState<DeployPlan | null>(null);
  const [problems, setProblems] = useState<PlanProblem[] | null>(null);
  const [source, setSource] = useState<string>('');

  const accept = useCallback((raw: unknown, from: string) => {
    // Robinhood Chain plans, the Ethereum plans (plan.mjs --ethereum / --remote, chain 1), the Base plan (plan.mjs
    // --base, chain 8453) and the next networks' plans (plan.mjs --remote, --privacy, --agentwallet on REMOTE_CHAINS).
    const cid = (raw as { chainId?: unknown } | null)?.chainId;
    const target = typeof cid === 'number' && REMOTE_PLAN_CHAINS.includes(cid) ? cid : undefined;
    const v = validatePlan(raw, target ? { chainId: target } : {});
    setSource(from);
    if (v.ok) {
      setPlan(v.plan);
      setProblems(null);
    } else {
      setPlan(null);
      setProblems(v.problems);
    }
  }, []);

  // Optional plan bundled with the site (public/deploy/plan.json). None is bundled: a missing file (404, or the SPA's
  // HTML fallback) leaves the file picker below as the way to load a plan.
  useEffect(() => {
    let off = false;
    fetch('/deploy/plan.json', { cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return;
        const j = await r.json();
        if (!off) accept(j, 'bundled /deploy/plan.json');
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [accept]);

  return (
    <div className="w-page w-dep">
      <PageHeader
        kicker="System · founder"
        title="Deploy contracts"
        lede="Sign the Omega deployment yourself, one step at a time, with your own wallet. This page never asks for a private key or a recovery phrase, never sends anything without your wallet asking you first, and talks to no server: it reads the chain through your wallet."
        actions={
          <Link to="/admin/activate" className="om-btn om-btn--outline om-btn--sm" data-testid="to-activate">
            Switch on swap routes
          </Link>
        }
      />
      <Section n="01" title="Plan">
        <div className="w-stack">
          <p>
            Load the plan file made by <code className="om-data">contracts/script/deploy/plan.mjs</code>. It lists every transaction the deploy scripts send, exactly as they sent them on a local copy of the chain.
          </p>
          <label className="w-row">
            <span className="om-micro">Plan file</span>
            <input
              type="file"
              accept="application/json,.json"
              data-testid="plan-file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                void f.text().then(
                  (t) => {
                    try {
                      accept(JSON.parse(t), f.name);
                    } catch {
                      setPlan(null);
                      setProblems([{ where: f.name, problem: 'not a JSON file' }]);
                    }
                  },
                  () => setProblems([{ where: f.name, problem: 'could not read the file' }]),
                );
                e.target.value = '';
              }}
            />
          </label>
          {problems ? (
            <div role="alert" className="w-note w-note--warn w-dep-danger" data-testid="plan-error">
              <strong>This plan is refused. Do not sign anything from it.</strong>
              <ul>
                {problems.map((p, i) => (
                  <li key={i}>
                    <span className="om-data">{p.where}</span>: {p.problem}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {!plan && !problems ? <p className="w-fresh">No plan loaded.</p> : null}
        </div>
      </Section>
      {plan ? <PlanView key={plan.planHash} plan={plan} source={source} /> : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the loaded plan

type Busy = { step: number; what: string } | null;

function PlanView({ plan, source }: { plan: DeployPlan; source: string }) {
  const w = useWallet();
  const steps = useMemo(() => allSteps(plan), [plan]);
  const [progress, setProgressState] = useState<Progress>(() => loadProgress(plan.planHash));
  const progressRef = useRef(progress);
  const setProgress = useCallback((f: (p: Progress) => Progress) => {
    const next = f(progressRef.current);
    progressRef.current = next;
    saveProgress(next);
    setProgressState(next);
  }, []);
  const [chain, setChain] = useState<ChainState | null>(null);
  const [chainErr, setChainErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [finality, setFinality] = useState<Record<number, Finality>>({});
  const done = completedCount(plan, progress);
  const total = steps.length;
  const rpc = (): Rpc | null => walletController().provider();
  const book = useMemo(() => configAddressBook(plan.chainId), [plan.chainId]);
  const shown = useMemo(() => displayLabels(plan, book), [plan, book]);
  const [fingerprint, setFingerprint] = useState('');
  const fpOk = fingerprintMatches(plan, fingerprint);
  const fpOkRef = useRef(fpOk);
  fpOkRef.current = fpOk;

  const refresh = useCallback(async () => {
    const p = walletController().provider();
    if (!p) {
      setChain(null);
      return null;
    }
    try {
      const st = await readChainState(p, plan);
      setChain(st);
      setChainErr(null);
      return st;
    } catch (e) {
      setChainErr(errText(e));
      return null;
    }
  }, [plan]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh, w.epoch, w.status, w.chainId, w.account]);

  const stop = useCallback(
    (step: number, reason: string) => {
      setProgress((p) => ({ ...p, stopped: { step, reason }, steps: { ...p.steps, [step]: { ...(p.steps[step] ?? { at: Date.now() }), status: 'failed', error: reason, at: Date.now() } } }));
    },
    [setProgress],
  );

  const finishSent = useCallback(
    async (s: PlanStep, hash: string) => {
      const p = rpc();
      if (!p) return;
      setBusy({ step: s.index, what: 'Waiting for the transaction to be included in a block…' });
      try {
        const receipt = await waitReceipt(p, hash);
        setBusy({ step: s.index, what: 'Checking the result against the plan…' });
        const r = await confirmStep(p, plan, s, hash, receipt);
        setProgress((pr) => ({ ...pr, steps: { ...pr.steps, [s.index]: { ...pr.steps[s.index], status: 'done', hash, block: r.block, contractAddress: r.contractAddress, at: Date.now() } }, completedAt: s.index === total - 1 ? Date.now() : pr.completedAt }));
      } catch (e) {
        stop(s.index, e instanceof StopError ? e.message : `Step ${s.index + 1}: ${errText(e)}`);
      } finally {
        setBusy(null);
        void refresh();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plan, total, stop, setProgress, refresh],
  );

  // A stop on a step that was sent can be checked again from the chain (for example after an incomplete receipt).
  // Nothing is sent: the same strict checks run on the mined transaction, and any difference stops the page again.
  const stoppedStep = progress.stopped ? steps.find((x) => x.index === progress.stopped!.step) : undefined;
  const stoppedHash = progress.stopped ? progress.steps[progress.stopped.step]?.hash : undefined;
  const recheckable = !!(stoppedStep && stoppedHash && stoppedStep.index === done && chain && chain.chainId === plan.chainId && sameAddress(chain.account, plan.deployer));
  const recheck = useCallback(() => {
    if (!stoppedStep || !stoppedHash) return;
    setProgress((p) => ({ ...p, stopped: null, steps: { ...p.steps, [stoppedStep.index]: { ...p.steps[stoppedStep.index], status: 'sent', error: undefined, at: Date.now() } } }));
    void finishSent(stoppedStep, stoppedHash);
  }, [stoppedStep, stoppedHash, setProgress, finishSent]);

  // Resume after a reload: wait for a sent step; settle a step whose wallet prompt was open when the page closed.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || progress.stopped || !chain || chain.chainId !== plan.chainId || !sameAddress(chain.account, plan.deployer)) return;
    resumed.current = true;
    const s = steps[done];
    const st = s ? progress.steps[s.index] : undefined;
    if (!s || !st) return;
    if (st.status === 'sent' && st.hash) void finishSent(s, st.hash);
    else if (st.status === 'signing' && chain.nonceLatest !== null) {
      void recoverSigning(rpc()!, plan, s, chain.nonceLatest).then((r) => {
        if (r === 'not_sent') setProgress((p) => ({ ...p, steps: Object.fromEntries(Object.entries(p.steps).filter(([k]) => Number(k) !== s.index)) }));
        else if (r === 'recovered') setProgress((p) => ({ ...p, steps: { ...p.steps, [s.index]: { status: 'done', recovered: true, contractAddress: s.expectedAddress, at: Date.now() } } }));
        else stop(s.index, `Step ${s.index + 1}: the page was closed while your wallet showed this step, and a transaction with its number (${s.nonce}) was sent since. This page cannot confirm it was this step. Check the account's latest transaction in the explorer; then generate a new plan.`);
      });
    }
  }, [chain, done, steps, progress, plan, finishSent, setProgress, stop]);

  // Finality of the signed steps (Arbitrum: safe = batch posted, finalized = parent chain final).
  useEffect(() => {
    const p = walletController().provider();
    if (!p || chain?.chainId !== plan.chainId) return;
    let off = false;
    const tick = async () => {
      const pending = steps.filter((s) => progress.steps[s.index]?.status === 'done' && progress.steps[s.index]?.block !== undefined && finality[s.index] !== 'finalized');
      if (!pending.length) return;
      const upd: Record<number, Finality> = {};
      const last = pending[pending.length - 1]!;
      const fLast = await finalityOf(p, progress.steps[last.index]!.block!);
      for (const s of pending) upd[s.index] = fLast === 'finalized' ? 'finalized' : await finalityOf(p, progress.steps[s.index]!.block!);
      if (!off) setFinality((f) => ({ ...f, ...upd }));
    };
    void tick();
    const t = setInterval(() => void tick(), 20_000);
    return () => {
      off = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, chain?.chainId, plan]);

  const checks = chain ? preflight(plan, chain, done) : null;
  const ready = fpOk && !!checks && checks.length === 4 && checks.every((c) => c.ok);

  // Synchronous lock: two clicks in the same frame both saw `busy` as null, and the wallet then sent the same step twice
  // (the second with the next transaction number), which moved every later contract address (Arbitrum, 2026-12-22).
  const signingRef = useRef(false);
  const sign = async (s: PlanStep) => {
    if (signingRef.current) return;
    signingRef.current = true;
    try {
      await signOnce(s);
    } finally {
      signingRef.current = false;
    }
  };

  const signOnce = async (s: PlanStep) => {
    setNotice(null);
    const p = rpc();
    if (!p || busy || progressRef.current.stopped) return;
    if (s.index !== completedCount(plan, progressRef.current)) return; // never skip
    if (!fpOkRef.current) {
      setNotice('Paste the plan fingerprint in section 04 first. Nothing was sent.');
      return;
    }
    const st = await refresh();
    const pre = st ? preflight(plan, st, s.index) : null;
    if (!pre || pre.length < 4 || pre.some((c) => !c.ok)) {
      setNotice('The checks above do not all pass. Nothing was sent.');
      return;
    }
    setBusy({ step: s.index, what: 'Simulating this step on the chain…' });
    let sent = false;
    try {
      const { gasLimit, alreadyDone } = await estimateStep(p, plan, s);
      if (alreadyDone) setNotice(`Step ${s.index + 1}: someone else already created this exact pool at the planned address (same settings; only the registry's "creator" differs). Send the step anyway: it fails on chain as a duplicate and uses up its transaction number, so every later address stays as planned. Your wallet may warn that it will fail.`);
      setProgress((pr) => ({ ...pr, steps: { ...pr.steps, [s.index]: { status: 'signing', gasLimit: gasLimit.toString(), at: Date.now() } } }));
      setBusy({ step: s.index, what: 'Approve the transaction in your wallet…' });
      const hash = await sendStep(p, plan, s, gasLimit);
      sent = true;
      setProgress((pr) => ({ ...pr, steps: { ...pr.steps, [s.index]: { ...pr.steps[s.index]!, status: 'sent', hash, at: Date.now() } } }));
      await finishSent(s, hash);
    } catch (e) {
      if (e instanceof StopError) stop(s.index, e.message);
      else if (!sent) {
        setProgress((pr) => ({ ...pr, steps: Object.fromEntries(Object.entries(pr.steps).filter(([k]) => Number(k) !== s.index)) }));
        setNotice(isUserRejection(e) ? 'You declined in your wallet. Nothing was sent.' : `Your wallet did not send it: ${errText(e)}. Nothing was sent. Re-check and try again.`);
      } else stop(s.index, `Step ${s.index + 1}: ${errText(e)}`);
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const gasPrice = chain?.chainId === plan.chainId ? chain.gasPrice : null;
  const totalGas = BigInt(plan.totals.gasUsedOnFork);
  const tests = testOnly(plan);

  return (
    <>
      {tests.length ? (
        <div role="alert" className="w-note w-note--warn w-dep-danger" data-testid="plan-test-only">
          <strong>Test-only or preview plan.</strong> It was made with adjustments that only make sense on a local copy of the chain, or from inputs that are not final (for example a setup-ceremony dry run or a simulated core). Do not sign it on a real chain.
          <ul>
            {tests.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <Section n="02" title="What this plan does">
        <Summary plan={plan} source={source} gasPrice={gasPrice} totalGas={totalGas} />
      </Section>
      <Section n="03" title="Who controls what afterwards">
        <Roles plan={plan} book={book} rpc={chain?.chainId === plan.chainId ? rpc() : null} />
      </Section>
      <Section n="04" title="Before you sign">
        <div className="w-stack" data-testid="preflight">
          <p>
            Plan fingerprint <code className="om-data w-dep-hash" data-testid="plan-hash">{plan.planHash}</code>
          </p>
          <label className="w-stack">
            <span className="om-micro">
              Paste the fingerprint <code className="om-data">plan.mjs</code> printed
            </span>
            <input
              type="text"
              className="om-data"
              spellCheck={false}
              autoComplete="off"
              placeholder="0x…"
              value={fingerprint}
              onChange={(e) => setFingerprint(e.target.value)}
              data-testid="plan-fingerprint-input"
              aria-invalid={fingerprint.trim() !== '' && !fpOk}
            />
          </label>
          <ul className="w-dep-checks">
            <li data-testid="pre-fingerprint" data-ok={fpOk ? 'yes' : 'no'} className={fpOk ? 'is-ok' : 'is-bad'}>
              <span className="om-data">{fpOk ? 'OK' : 'NO'}</span> <strong>Plan fingerprint</strong> {fpOk ? 'matches' : fingerprint.trim() ? 'does not match' : 'not entered'}
            </li>
          </ul>
          {w.status !== 'connected' ? <Note k="Wallet">Connect your wallet (left side, “Connect wallet”). Pick the account {plan.deployer}.</Note> : null}
          {chainErr ? <Note k="Wallet" tone="warn">Could not read from your wallet: {chainErr}</Note> : null}
          {checks ? (
            <ul className="w-dep-checks">
              {checks.map((c) => (
                <li key={c.id} data-testid={`pre-${c.id}`} data-ok={c.ok ? 'yes' : 'no'} className={c.ok ? 'is-ok' : 'is-bad'}>
                  <span className="om-data">{c.ok ? 'OK' : 'NO'}</span> <strong>{c.label}</strong> {c.detail}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="w-row">
            {chain && chain.chainId !== plan.chainId ? (
              <>
                <Button variant="ink" data-testid="switch-chain" onClick={() => void walletController().switchNetwork(plan.chainId).then(() => refresh(), (e) => setNotice(`Switch refused: ${errText(e)}`))}>
                  Switch wallet to {deployChainName(plan.chainId)}
                </Button>
                <Button variant="outline" data-testid="add-chain" onClick={() => void walletController().addNetwork(plan.chainId).then(() => refresh(), (e) => setNotice(`Add refused: ${errText(e)}`))}>
                  Add {deployChainName(plan.chainId)} to wallet
                </Button>
              </>
            ) : null}
            <Button variant="quiet" data-testid="recheck" onClick={() => void refresh()}>
              Re-check
            </Button>
          </div>
        </div>
      </Section>
      <Section n="05" title="Sign, step by step" aside={<span className="om-micro" data-testid="progress-count">{done} of {total} done</span>}>
        <div className="w-stack">
          {progress.stopped ? (
            <div role="alert" className="w-note w-note--warn w-dep-danger" data-testid="stop-reason">
              <strong>Stopped at step {progress.stopped.step + 1}. Do not continue with this plan.</strong> {progress.stopped.reason}
              {recheckable ? (
                <div className="w-row" style={{ marginTop: 8 }}>
                  <button type="button" className="w-btn" data-testid="recheck-step" disabled={!!busy} onClick={recheck}>
                    Check step {progress.stopped.step + 1} again
                  </button>
                  <span className="om-micro">Reads the sent transaction from the chain and runs every check again. Nothing is sent.</span>
                </div>
              ) : null}
            </div>
          ) : null}
          {notice ? (
            <p role="status" className="w-note w-note--warn" data-testid="sign-notice">
              {notice}
            </p>
          ) : null}
          {plan.phases.map((ph) => (
            <PhaseSteps key={ph.id} plan={plan} shown={shown} book={book} phase={ph} progress={progress} done={done} total={total} busy={busy} ready={ready} gasPrice={gasPrice} finality={finality} onSign={(s) => void sign(s)} />
          ))}
        </div>
      </Section>
      {plan.phases.map((ph, i) => {
        const phaseDone = ph.steps.length > 0 && ph.steps.every((s) => progress.steps[s.index]?.status === 'done');
        return phaseDone && ph.verification ? (
          <Section key={ph.id} n={`06${String.fromCharCode(97 + i)}`} title={`Check the result: ${ph.title.toLowerCase()}`}>
            <Verification plan={plan} phase={ph} />
          </Section>
        ) : null;
      })}
      {/* Role follow-ups (e.g. acceptAdmin) also show when this browser has no progress for the plan but the chain shows
          every step sent (the deployer's nonce is past the plan): the role account may be connected from another
          browser or profile than the one that signed the steps. */}
      {(done === total || (!!chain && chain.chainId === plan.chainId && chain.nonceLatest !== null && chain.nonceLatest >= plan.startNonce + total)) && total > 0 ? (
        <Section n="07" title="Multisig follow-up">
          <SafeBatches plan={plan} book={book} />
        </Section>
      ) : null}
      {done === total && total > 0 ? (
        <Section n="08" title="Next: update app config">
          <AppConfig plan={plan} progress={progress} steps={steps} />
        </Section>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------------------------------------ summary

function Summary({ plan, source, gasPrice, totalGas }: { plan: DeployPlan; source: string; gasPrice: bigint | null; totalGas: bigint }) {
  const creates = allSteps(plan).filter((s) => s.kind === 'create');
  const extra = allSteps(plan).flatMap((s) => s.additionalContracts);
  return (
    <div className="w-stack" data-testid="plan-summary">
      <p>
        <strong data-testid="summary-steps">
          {plan.totals.steps} transactions, {creates.length + extra.length} new contracts
        </strong>
        , from {plan.deployer} starting at transaction number {plan.startNonce}. Total gas about {totalGas.toLocaleString('en-US')}
        {gasPrice !== null ? (
          <>
            {' '}
            · cost about <strong data-testid="summary-cost">{fmtEth(totalGas * gasPrice)} ETH</strong> at today’s gas price
          </>
        ) : (
          ` · connect your wallet on ${deployChainName(plan.chainId)} to see the cost`
        )}
        .
      </p>
      {plan.warnings.length ? (
        <div className="w-note w-note--warn" data-testid="plan-warnings">
          <strong>Generator warnings</strong>
          <ul>
            {plan.warnings.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan.phases.map((ph) => (
        <div key={ph.id}>
          <p className="om-micro">
            {ph.title} · {ph.steps.length} steps
          </p>
          {ph.steps.length === 0 ? <p className="w-fresh">Nothing to send in this part.</p> : null}
          <ol className="w-dep-list">
            {ph.steps
              .filter((s) => s.kind === 'create')
              .map((s) => (
                <li key={s.index}>
                  {humanContractName(s.contractName)} <span className="w-fresh om-data">{s.contractName ?? 'raw bytecode'} · {s.expectedAddress}</span>
                  {s.additionalContracts.map((a) => (
                    <span key={a.address} className="w-fresh om-data">
                      {' '}
                      + {a.contractName ?? 'contract'} {a.address}
                    </span>
                  ))}
                </li>
              ))}
          </ol>
          {ph.notes.length ? (
            <details>
              <summary className="om-micro">Left out or left for later ({ph.notes.length})</summary>
              <ul>
                {ph.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ))}
      <details>
        <summary className="om-micro">Inputs of this plan</summary>
        <dl className="w-dep-dl om-data">
          <dt>Loaded from</dt>
          <dd>{source}</dd>
          <dt>Config</dt>
          <dd data-testid="config-hash">
            {plan.config.file} · sha256 {plan.config.sha256}
          </dd>
          <dt>Compiler</dt>
          <dd>
            solc {plan.build.solc} · {plan.build.forge}
          </dd>
          <dt>Sources</dt>
          <dd>
            {plan.build.sourceFiles} files in contracts/src · sha256 {plan.build.sourcesHash} · scripts {plan.build.scriptsHash}
          </dd>
          <dt>Generated</dt>
          <dd>
            {String(plan.generation.generatedAt ?? '?')} · fork block {String(plan.generation.forkBlock ?? '?')}
          </dd>
        </dl>
      </details>
    </div>
  );
}

function Roles({ plan, book, rpc }: { plan: DeployPlan; book: AddressBook; rpc: Rpc | null }) {
  const warns = roleWarnings(plan);
  const grants = finalRoleGrants(plan);
  const [codes, setCodes] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!rpc) return;
    let off = false;
    void (async () => {
      const out: Record<string, boolean> = {};
      for (const a of new Set(Object.values(plan.roles).map((x) => x.toLowerCase()))) {
        const c = (await rpc.request({ method: 'eth_getCode', params: [a, 'latest'] }).catch(() => '0x')) as string;
        out[a] = typeof c === 'string' && c.length > 2;
      }
      if (!off) setCodes(out);
    })();
    return () => {
      off = true;
    };
  }, [rpc, plan]);
  return (
    <div className="w-stack" data-testid="roles">
      {warns.length ? (
        <div role="alert" className="w-note w-note--warn w-dep-danger" data-testid="role-warnings">
          {warns.map((x, i) => (
            <p key={i}>
              <strong>{x.level === 'danger' ? 'DANGER' : 'Check'}</strong> {x.text}
            </p>
          ))}
        </div>
      ) : (
        <p className="w-fresh" data-testid="role-ok">
          No role is your deployer wallet or the zero address.
        </p>
      )}
      <table className="w-table" aria-label="Role addresses">
        <thead>
          <tr>
            <th>Role (config)</th>
            <th>Address</th>
            <th>On chain</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(plan.roles).map(([k, a]) => {
            const bad = sameAddress(a, plan.deployer) || sameAddress(a, ZERO_ADDRESS);
            const code = codes[a.toLowerCase()];
            return (
              <tr key={k} className={bad ? 'w-dep-bad' : undefined}>
                <td>
                  {k} <FromPlan />
                </td>
                <td>
                  <mark className="w-dep-addr om-data" data-testid={`role-${k}`}>
                    {a}
                  </mark>
                  {(() => {
                    const l = labelAddress(a, plan, book);
                    return l.source === 'config' ? <span className="w-fresh"> {l.label}</span> : null;
                  })()}
                </td>
                <td className="om-data">{code === undefined ? 'n/a' : code ? 'contract (Safe?)' : 'NO CODE: not a Safe'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <details>
        <summary className="om-micro">Roles this plan grants ({grants.length})</summary>
        <table className="w-table" aria-label="Roles granted by the plan">
          <thead>
            <tr>
              <th>Contract</th>
              <th>Role</th>
              <th>Holder</th>
            </tr>
          </thead>
          <tbody>
            {grants.map((g, i) => (
              <tr key={i}>
                <td>{g.contractName ?? g.contract}</td>
                <td>{g.roleName}</td>
                <td>
                  <AddrName l={labelAddress(g.holder, plan, book)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="w-fresh">Constructor-set owners (for example the fee settings owner) are checked by the verification reads after deployment.</p>
      </details>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ steps

const FIN_TEXT: Record<Finality, string> = { included: 'included in a block', safe: 'posted to Ethereum (safe)', finalized: 'final on Ethereum' };

function PhaseSteps(props: { plan: DeployPlan; shown: Pick<DeployPlan, 'labels' | 'deployer'>; book: AddressBook; phase: PlanPhase; progress: Progress; done: number; total: number; busy: Busy; ready: boolean; gasPrice: bigint | null; finality: Record<number, Finality>; onSign: (s: PlanStep) => void }) {
  const { plan, shown, book, phase, progress, done, total, busy, ready, gasPrice, finality, onSign } = props;
  return (
    <div className="w-stack" data-testid={`phase-${phase.id}`}>
      <p className="om-micro">
        {phase.title} · {phase.steps.length} steps
      </p>
      {phase.steps.length === 0 ? <p className="w-fresh">Nothing to send in this part.</p> : null}
      <ol className="w-dep-steps">
        {phase.steps.map((s) => {
          const st = progress.steps[s.index];
          const isCurrent = s.index === done && !progress.stopped;
          const status = st?.status ?? (isCurrent ? 'next' : 'waiting');
          const text = describeStep(s, shown);
          const cost = gasPrice !== null ? fmtEth(BigInt(s.gasUsedOnFork) * gasPrice) : null;
          return (
            <li key={s.index} data-testid={`step-${s.index + 1}`} data-status={status} className={`w-dep-step is-${status}`}>
              {isCurrent ? (
                <div className="w-stack">
                  <p className="w-dep-now" data-testid="step-now">
                    <strong>
                      Step {s.index + 1} of {total}:
                    </strong>{' '}
                    {text}. Your wallet will ask you to approve.{cost !== null ? ` Cost about ${cost} ETH.` : ''}
                    {BigInt(s.value) > 0n ? <strong> This step also sends {fmtEth(BigInt(s.value))} ETH.</strong> : null}
                  </p>
                  {s.kind === 'create' ? (
                    <p className="w-fresh om-data">
                      New contract address: {s.expectedAddress}
                    </p>
                  ) : null}
                  <div className="w-row">
                    <Button variant="ink" data-testid="sign-step" disabled={!ready || !!busy} busy={busy?.step === s.index} onClick={() => onSign(s)}>
                      Sign step {s.index + 1}
                    </Button>
                    {busy?.step === s.index ? (
                      <span role="status" className="w-fresh" data-testid="step-busy">
                        {busy.what}
                      </span>
                    ) : !ready ? (
                      <span className="w-fresh">Signing is locked until every check in section 04 passes.</span>
                    ) : null}
                  </div>
                  <StepDetails plan={plan} shown={shown} book={book} s={s} open={false} />
                </div>
              ) : (
                <div>
                  <span className="om-data w-dep-n">{s.index + 1}</span> {text}
                  {st?.status === 'done' ? (
                    <span className="w-fresh om-data">
                      {' '}
                      · done{st.recovered ? ' (found on chain after a reload)' : ''}
                      {st.hash ? ` · ${st.hash}` : ''}
                      {st.block !== undefined ? ` · block ${st.block} · ${FIN_TEXT[finality[s.index] ?? 'included']}` : ''}
                    </span>
                  ) : st?.status === 'sent' ? (
                    <span className="w-fresh om-data"> · sent {st.hash}, waiting</span>
                  ) : st?.status === 'failed' ? (
                    <strong> · stopped here</strong>
                  ) : null}
                  {st?.status === 'done' || st?.status === 'failed' ? <StepDetails plan={plan} shown={shown} book={book} s={s} open={false} /> : null}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function StepDetails({ plan, shown, book, s, open }: { plan: DeployPlan; shown: Pick<DeployPlan, 'labels' | 'deployer'>; book: AddressBook; s: PlanStep; open: boolean }) {
  const decoded = s.kind === 'call' ? decodeStepCall(s) : null;
  const report = useMemo(() => {
    if (s.kind !== 'call' || !s.to) return null;
    const planned = new Set(allSteps(plan).flatMap((x) => [x.expectedAddress, ...x.additionalContracts.map((a) => a.address)]).filter(Boolean).map((a) => a!.toLowerCase()));
    return analyzeTransaction(
      { from: plan.deployer as `0x${string}`, to: s.to as `0x${string}`, data: s.data as `0x${string}`, value: BigInt(s.value) },
      { chainId: plan.chainId, now: Date.now(), contractInfo: (a) => (planned.has(a.toLowerCase()) ? { verification: 'verified', name: 'created by this plan', source: 'deployment plan (code hash checked at creation)' } : undefined) },
    );
  }, [plan, s]);
  return (
    <details open={open} className="w-dep-details">
      <summary className="om-micro">Expert details</summary>
      <dl className="w-dep-dl om-data">
        <dt>Kind</dt>
        <dd>{s.kind === 'create' ? 'contract creation' : 'contract call'}</dd>
        <dt>{s.kind === 'create' ? 'New address' : 'To'}</dt>
        <dd>{s.kind === 'create' ? `${s.expectedAddress} (= your address + transaction number ${s.nonce})` : <AddrName l={labelAddress(s.to!, plan, book)} />}</dd>
        <dt>Transaction number (nonce)</dt>
        <dd>{s.nonce}</dd>
        <dt>Value</dt>
        <dd>{BigInt(s.value).toString()} wei</dd>
        <dt>Gas on the fork</dt>
        <dd>{s.gasUsedOnFork.toLocaleString('en-US')} (the wallet gets a fresh estimate + 25%)</dd>
        {s.contractName ? (
          <>
            <dt>Contract</dt>
            <dd>{s.contractName}</dd>
          </>
        ) : null}
        {decoded?.ok ? (
          <>
            <dt>Function</dt>
            <dd>
              {decoded.functionName}(
              {decoded.args.map((a, i) => (
                <span key={i}>
                  {i ? ', ' : ''}
                  {decoded.inputs[i]?.name ? `${decoded.inputs[i]!.name}=` : ''}
                  {formatStepArg(a, decoded.inputs[i] as AbiParamLike | undefined, shown)}
                </span>
              ))}
              )
            </dd>
          </>
        ) : null}
        {s.kind === 'create' && s.args.length ? (
          <>
            <dt>Constructor arguments (as forge reported)</dt>
            <dd>{s.args.join(', ')}</dd>
          </>
        ) : null}
        {s.runtimeCode ? (
          <>
            <dt>Expected code</dt>
            <dd>
              {s.runtimeCode.length} bytes · keccak {s.runtimeCode.hash}
              {s.runtimeCode.mask.length ? ` · ${s.runtimeCode.mask.length} time-dependent slot(s) masked, masked hash ${s.runtimeCode.maskedHash}` : ''}
            </dd>
            <dt>Matches compiled source</dt>
            <dd>{s.initcodeMatchesArtifact === null ? 'raw bytecode (no source artifact)' : s.initcodeMatchesArtifact ? 'yes (init code starts with the artifact in contracts/out)' : 'NO'}</dd>
          </>
        ) : null}
        {s.additionalContracts.map((a) => (
          <span key={a.address}>
            <dt>Also created</dt>
            <dd>
              {a.contractName ?? 'contract'} at {a.address} · {a.runtimeCode.length} bytes
            </dd>
          </span>
        ))}
        {s.timeDependentData ? (
          <>
            <dt>Note</dt>
            <dd>The data of this step depends on the time the plan was made.</dd>
          </>
        ) : null}
        {report ? (
          <>
            <dt>Security check</dt>
            <dd>
              {report.verdictText}
              {report.findings.filter((f) => f.severity !== 'info').map((f) => (
                <span key={f.id}> · {f.title}</span>
              ))}
            </dd>
          </>
        ) : s.kind === 'create' ? (
          <>
            <dt>Security check</dt>
            <dd>Creates a contract. No token, approval or payment is involved.</dd>
          </>
        ) : null}
        <dt>Data ({(s.data.length - 2) / 2} bytes)</dt>
        <dd>
          <textarea className="w-dep-data om-data" readOnly rows={3} value={s.data} aria-label={`Data of step ${s.index + 1}`} />
        </dd>
      </dl>
    </details>
  );
}

// ------------------------------------------------------------------------------------------------ verification

function Verification({ plan, phase }: { plan: DeployPlan; phase: PlanPhase }) {
  const [res, setRes] = useState<CheckResult[] | null>(null);
  const [code, setCode] = useState<{ address: string; name: string; ok: boolean; reason?: string }[] | null>(null);
  const [prog, setProg] = useState<[number, number] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    const p = walletController().provider();
    if (!p) return setErr('Connect your wallet first.');
    setErr(null);
    setRes(null);
    try {
      setCode(await verifyPhaseCode(p, phase));
      setRes(await runVerification(p, phase, (d, t) => setProg([d, t])));
    } catch (e) {
      setErr(errText(e));
    }
  };
  const all = res ?? [];
  const fails = all.filter((c) => c.status === 'fail').length + (code ?? []).filter((c) => !c.ok).length;
  const warns = all.filter((c) => c.status === 'warn').length;
  const reads = all.reduce((n, c) => n + c.results.length, 0);
  return (
    <div className="w-stack" data-testid={`verify-${phase.id}`}>
      <p>
        Replays the {phase.verification!.checks.reduce((n, c) => n + c.reads.length, 0)} reads of <code className="om-data">VerifyOmegaDeployment</code> on the live chain (through your wallet) and checks the code of every new contract. On the local copy, the script reported {phase.verification!.forkPassed} checks passed.
      </p>
      <div className="w-row">
        <Button variant="ink" data-testid="verify-run" onClick={() => void run()}>
          Run the checks
        </Button>
        {prog && !res ? <span className="w-fresh">{prog[0]} of {prog[1]} reads…</span> : null}
      </div>
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      {res && code ? (
        <>
          <p data-testid="verify-summary" data-fails={fails} className={fails ? 'w-note w-note--warn w-dep-danger' : 'w-note'}>
            <strong>{fails ? `${fails} check(s) FAILED` : 'All checks pass'}</strong> · {all.length - all.filter((c) => c.status !== 'pass').length} of {all.length} checks pass · {reads} reads · {code.filter((c) => c.ok).length} of {code.length} contracts have the planned code
            {warns ? ` · ${warns} check(s) read a pre-existing contract that changed since the plan (look at them)` : ''}
          </p>
          <details open={fails > 0}>
            <summary className="om-micro">Every check</summary>
            <ul className="w-dep-checks">
              {code.map((c) => (
                <li key={c.address} className={c.ok ? 'is-ok' : 'is-bad'} data-testid="verify-code">
                  <span className="om-data">{c.ok ? 'PASS' : 'FAIL'}</span> code of {c.name} at {c.address}
                  {c.reason ? `: ${c.reason}` : ''}
                </li>
              ))}
              {all.map((c, i) => (
                <li key={i} className={c.status === 'pass' ? 'is-ok' : 'is-bad'} data-testid="verify-check" data-status={c.status}>
                  <span className="om-data">{c.status.toUpperCase()}</span> {c.label.replace(/^PASS /, '')}
                  {c.results
                    .filter((r) => r.status !== 'pass')
                    .map((r, j) => (
                      <div key={j} className="w-fresh om-data">
                        {r.status === 'dynamic' ? 'depends on deployment time:' : r.status === 'changed' ? 'external contract changed:' : 'MISMATCH:'} {r.read.signature ?? r.read.data.slice(0, 10)} on {r.read.to} → {r.got.ok ? r.got.output.slice(0, 74) : 'reverted'} (fork: {r.read.expectOk ? r.read.expectOutput.slice(0, 74) : 'reverted'})
                      </div>
                    ))}
                </li>
              ))}
            </ul>
          </details>
        </>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ follow-ups

function SafeBatches({ plan, book }: { plan: DeployPlan; book: AddressBook }) {
  const w = useWallet();
  const [sent, setSent] = useState<Record<number, { status: 'sending' | 'done' | 'failed'; text: string }>>({});
  const actions = plan.phases.flatMap((p) => p.safeActions);
  if (!actions.length) return <p className="w-fresh" data-testid="safe-none">The scripts printed no transaction that only a multisig can send.</p>;
  const bySafe = new Map<string, { a: (typeof actions)[number]; i: number }[]>();
  actions.forEach((a, i) => bySafe.set(a.safe.toLowerCase(), [...(bySafe.get(a.safe.toLowerCase()) ?? []), { a, i }]));
  // A role that is a plain wallet account (not a Safe) sends its follow-up itself, from this page, once connected.
  const sendFromWallet = async (a: (typeof actions)[number], i: number) => {
    const p = walletController().provider();
    if (!p) return;
    setSent((m) => ({ ...m, [i]: { status: 'sending', text: 'Waiting for your wallet…' } }));
    try {
      const h = await sendRoleAction(p, plan, a);
      setSent((m) => ({ ...m, [i]: { status: 'sending', text: `Sent ${h}. Waiting for the block…` } }));
      const r = await waitReceipt(p, h);
      setSent((m) => ({ ...m, [i]: r.status === '0x1' ? { status: 'done', text: `Done in block ${Number(r.blockNumber)} · ${h}` } : { status: 'failed', text: `The transaction failed on chain · ${h}` } }));
    } catch (e) {
      setSent((m) => ({ ...m, [i]: { status: 'failed', text: isUserRejection(e) ? 'You declined in your wallet. Nothing was sent.' : errText(e) } }));
    }
  };
  return (
    <div className="w-stack" data-testid="safe-batches">
      {[...bySafe.entries()].map(([safe, acts]) => {
        const connected = w.status === 'connected' && !!w.account && sameAddress(w.account, safe);
        return (
          <div key={safe} className="w-stack">
            <p>
              For the <strong>{acts[0]!.a.safeRole}</strong> <FromPlan /> account <mark className="w-dep-addr om-data">{acts[0]!.a.safe}</mark>: {acts.length} transaction(s). Your deployer wallet cannot send these. If this account is your own wallet, connect it on this page and send each one here; if it is a Safe, use the batch file.
            </p>
            <ol>
              {acts.map(({ a, i }) => (
                <li key={i} className="om-data" data-testid="safe-action">
                  {a.summary} <FromPlan /> · to <AddrName l={labelAddress(a.to, plan, book)} /> · data {a.data}
                  {connected ? (
                    <>
                      {' '}
                      <Button size="sm" data-testid="safe-send" disabled={sent[i]?.status === 'sending' || sent[i]?.status === 'done'} onClick={() => void sendFromWallet(a, i)}>
                        Send from this wallet
                      </Button>
                    </>
                  ) : null}
                  {sent[i] ? (
                    <span role="status" data-testid="safe-sent" data-status={sent[i]!.status}>
                      {' '}
                      {sent[i]!.text}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
            <Button variant="outline" data-testid="safe-download" onClick={() => download(deploySafeBatchJson(plan.chainId, acts[0]!.a.safe, acts.map((x) => x.a)), `omega-deploy-${acts[0]!.a.safeRole}-safe-batch.json`)}>
              Download Safe batch file
            </Button>
          </div>
        );
      })}
      <Note k="Next">Own wallet: connect that account here and press “Send from this wallet”. Safe: import the file in its Transaction Builder, check every line, collect signatures there.</Note>
    </div>
  );
}

function AppConfig({ plan, progress, steps }: { plan: DeployPlan; progress: Progress; steps: PlanStep[] }) {
  const file = useMemo(
    () =>
      buildDeploymentsFile(
        plan,
        steps.map((s) => {
          const st = progress.steps[s.index]!;
          return { step: s.index + 1, nonce: s.nonce, hash: st.hash ?? '0x', block: st.block ?? 0, label: describeStep(s, plan), contractAddress: s.expectedAddress };
        }),
        new Date(progress.completedAt ?? Date.now()).toISOString(),
      ),
    [plan, progress, steps],
  );
  const json = JSON.stringify(file, null, 2);
  const fileName = deploymentsFileName(plan);
  const ts = deploymentsTsSource(file);
  const pick = (k: string) => file.contracts[k] && !sameAddress(file.contracts[k], ZERO_ADDRESS);
  const addon = fileName !== 'omega.json';
  return (
    <div className="w-stack" data-testid="app-config">
      <ol>
        <li>
          Save this file as <code className="om-data" data-testid="deployments-name">contracts/deployments/{plan.chainId}/{fileName}</code>.{' '}
          <Button size="sm" variant="outline" data-testid="deployments-download" onClick={() => download(json + '\n', fileName)}>
            Download {fileName}
          </Button>
        </li>
        <li>
          Run <code className="om-data">node packages/chain/scripts/gen-deployments.mjs</code>. It checks the file{addon ? <>, merges it with the core file <code className="om-data">omega.json</code> next to it</> : null} and writes <code className="om-data">packages/chain/src/deployments.{plan.chainId}.ts</code>{addon ? null : ' (content below)'}.
        </li>
        <li>
          Rebuild the apps. They then read: {pick('feeConfig') ? 'OMEGA_FEE_CONFIG_DEPLOYMENTS (feeConfig), ' : ''}
          {pick('universalSwapAdapter') ? 'UNIVERSAL_ADAPTER_DEPLOYMENTS (universalSwapAdapter), ' : ''}
          {pick('ponsV2Venue') ? 'PONS_V2_VENUE_DEPLOYMENTS (ponsV2Venue), ' : ''}and every other address through <code className="om-data">omegaDeployment({plan.chainId}, key)</code>.
        </li>
      </ol>
      <table className="w-table" aria-label="Deployed addresses">
        <thead>
          <tr>
            <th>Key</th>
            <th>Address</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(file.contracts)
            .filter(([, a]) => !sameAddress(a, ZERO_ADDRESS))
            .map(([k, a]) => (
              <tr key={k}>
                <td className="om-data">{k}</td>
                <td className="om-data" data-testid={`deployed-${k}`}>
                  {a}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
      <details>
        <summary className="om-micro">{fileName}</summary>
        <textarea className="w-dep-data om-data" readOnly rows={12} value={json} data-testid="deployments-json" aria-label="Deployments file" />
      </details>
      <details>
        <summary className="om-micro">deployments.{plan.chainId}.ts{addon ? ' (this add-on alone; gen-deployments.mjs writes the merged file)' : ''}</summary>
        <textarea className="w-dep-data om-data" readOnly rows={12} value={ts} data-testid="deployments-ts" aria-label="Generated TypeScript" />
      </details>
    </div>
  );
}
