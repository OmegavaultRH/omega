/**
 * /handoff — signing page for the extension (which never signs). See flows/handoff.ts for the protocol.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, EmptyState, ErrorState, Row, RuledList, Stamp } from '@omega/design';
import { canonicalBridgeDeployment, explorerTxUrl } from '@omega/chain';
import { formatUnits } from '@omega/domain';
import { PageHeader, Section, Note, ExtLink, Link, StateWord, errorParams, useRecovery } from '../app/ui.tsx';
import { walletController } from '../state/app.ts';
import { useJobs, useView } from '../app/hooks.ts';
import { checkExtensionId, configuredExtensionIds, extensionRuntime, grantedPermissions, kindFor, markUsed, needsHandoffGas, parseHandoffFragment, prepareHandoffGas, PROBLEM_TEXT, sendToExtension, usedRecord, validateHandoff, type HandoffGas, type HandoffParams, type Validated } from '../flows/handoff.ts';
import { readClient } from '../data/clients.ts';
import { analyze } from '../flows/security.ts';
import { txMaterial } from '../flows/vault.ts';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { TxFlow } from '../components/TxFlow.tsx';
import { AnalysisView } from '../components/Findings.tsx';
import { chainLabel } from '../wallet/walletController.ts';
import { ENV_INFO } from '../state/settings.ts';

type Stage =
  | { k: 'no_params' }
  | { k: 'no_channel' }
  | { k: 'untrusted_ext'; message: string }
  | { k: 'loading' }
  | { k: 'refused'; code: string; message: string }
  | { k: 'invalid'; message: string }
  | { k: 'ready'; v: Validated };

/** Fragment is read once at module load, before anything can log or forward it, and then stripped. */
let captured: HandoffParams | null | undefined;
function captureOnce(): HandoffParams | null {
  if (captured !== undefined) return captured;
  captured = parseHandoffFragment(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  return captured;
}

export default function Handoff() {
  const params = useMemo(captureOnce, []);
  const v = useView();
  const recovery = useRecovery();
  const [stage, setStage] = useState<Stage>({ k: 'loading' });
  const [localJob, setLocalJob] = useState<string | null>(null);
  const [report, setReport] = useState<null | { state: 'sent' | 'duplicate' | 'failed'; hash: `0x${string}`; message?: string }>(null);
  const [rejected, setRejected] = useState(false);
  const used = params ? usedRecord(params.jobId) : null;
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!params) return setStage({ k: 'no_params' });
    const trust = checkExtensionId(params.ext, configuredExtensionIds());
    if (!trust.ok) return setStage({ k: 'untrusted_ext', message: trust.message });
    const rt = extensionRuntime();
    if (!rt) return setStage({ k: 'no_channel' });
    void sendToExtension(rt, params.ext, 'handoff.get', { jobId: params.jobId, token: params.token }).then((r) => {
      if (!r.ok) return setStage({ k: 'refused', code: r.error.code, message: r.error.message });
      const val = validateHandoff(r.data, params, Date.now());
      setStage(val.ok ? { k: 'ready', v: val.v } : { k: 'invalid', message: val.error });
    });
  }, [params]);

  const reportHash = async (hash: `0x${string}`, chainId: number) => {
    if (!params) return;
    try {
      markUsed(params.jobId, hash, chainId);
    } catch (e) {
      return setReport({ state: 'failed', hash, message: (e as Error).message });
    }
    const rt = extensionRuntime();
    const r = rt ? await sendToExtension(rt, params.ext, 'handoff.report', { jobId: params.jobId, token: params.token, txHash: hash, chainId }) : { ok: false as const, error: { code: 'unavailable', message: 'Extension not reachable.' } };
    setReport(r.ok ? { state: (r.data as { duplicate?: boolean })?.duplicate ? 'duplicate' : 'sent', hash } : { state: 'failed', hash, message: `${r.error.code}: ${r.error.message}` });
  };

  const reject = () => {
    if (!params || rejected) return;
    setRejected(true);
    const rt = extensionRuntime();
    if (rt) void sendToExtension(rt, params.ext, 'handoff.reject', { jobId: params.jobId, token: params.token });
  };

  const ready = stage.k === 'ready' ? stage.v : null;
  const analysis = useMemo(() => (ready ? analyze({ from: ready.from, to: ready.tx.to, data: ready.tx.data, value: ready.tx.value }, { chainId: ready.tx.chainId, ...(v.walletChainId ? { walletChainId: v.walletChainId } : {}), now: Date.now() }) : null), [ready, v.walletChainId]);

  // The local mirror job opens only once the wallet is the reviewed sender on the transaction's chain. Connecting moves a
  // wallet to this page's home network, and a wallet network or account change ends every open review; a mirror opened
  // earlier would already be gone when the wallet comes back (e.g. a Base job). A mirror ended that way (never sent, not
  // declined by the user) is replaced by a fresh review of the same payload: single use stays with the extension token
  // and markUsed.
  const all = useJobs();
  const mirror = localJob ? all.find((j) => j.job.id === localJob) : undefined;
  useEffect(() => {
    if (localJob && mirror && !rejected && mirror.job.state !== 'review' && !mirror.job.txHash && mirror.meta.endedReason?.startsWith('Wallet ')) setLocalJob(null);
  }, [localJob, mirror, rejected]);
  const walletReady = !!ready && v.connected && v.account?.toLowerCase() === ready.from && v.walletChainId === ready.tx.chainId;

  useEffect(() => {
    if (!ready || localJob || used || ready.problems.length || !walletReady || rejected) return;
    const material = txMaterial(ready.from, ready.tx);
    const job = openReview(jobs(), { kind: kindFor(ready.tx.data, ready.tx.to), material, meta: { title: ready.data.summary || 'Extension handoff', route: '/activity', summary: `Extension job ${ready.data.jobId} · payload ${ready.commitment.slice(0, 18)}…`, environment: v.env }, quote: { quoteId: `handoff:${ready.data.jobId}`, expiresAt: ready.data.expiresAt, providerId: 'omega-extension' } });
    setLocalJob(job.job.id);
  }, [ready, localJob, used, v.env, walletReady, rejected]);

  return (
    <div className="w-page">
      <PageHeader kicker="Check · Extension handoff" title="Sign in your wallet" stamps={<StateWord label="Live" />} lede="The OMEGA extension sent you here to approve a transaction in your own wallet. We checked it again; your wallet will ask you to approve exactly this, once. The extension itself never signs anything." />
      {stage.k === 'no_params' ? (
        <EmptyState headingLevel={2} title="Nothing to sign" body="This page opens when you press Authorize in the extension. Each link works only once, so reloading shows this message." action={<Link to="/activity" className="om-btn om-btn--outline">Open Activity</Link>} />
      ) : stage.k === 'no_channel' ? (
        <ErrorState code="unknown" onAction={() => location.reload()} detail="The Omega extension can’t reach this page. Open the link from the Omega extension again, in this same browser, and make sure the extension is the latest download." />
      ) : stage.k === 'untrusted_ext' ? (
        <div data-testid="handoff-untrusted">
          <EmptyState title="Unknown extension, refused" body={stage.message} />
        </div>
      ) : stage.k === 'loading' ? (
        <p className="w-fresh" role="status">Getting the transaction from the extension…</p>
      ) : stage.k === 'refused' ? (
        stage.code === 'conflict' ? (
          /another tab/.test(stage.message) ? (
            <EmptyState title="Opened in another tab, nothing to sign here" body="This one-time link was already opened. Finish in that tab, or press Authorize in the extension again for a new link. Nothing will be signed twice." />
          ) : (
            <EmptyState title="Already submitted, nothing to sign" body="The extension already has a transaction for this job. Nothing will be signed again." />
          )
        ) : stage.code === 'expired' ? (
          <Note k="Expired" tone="warn">This request expired. Review the transaction again in the extension; nothing was sent.</Note>
        ) : (
          <EmptyState title="The extension refused" body={`${stage.code}: ${stage.message}`} />
        )
      ) : stage.k === 'invalid' ? (
        <ErrorState code="unknown" onAction={recovery} detail={stage.message} />
      ) : (
        <ReadyView v={stage.v} used={used} report={report} rejected={rejected} localJob={localJob} analysis={analysis} onSubmitted={(h) => void reportHash(h, stage.v.tx.chainId)} onRejected={reject} onReReport={() => used && void reportHash(used.txHash, used.chainId)} />
      )}
    </div>
  );
}

function ReadyView({ v: val, used, report, rejected, localJob, analysis, onSubmitted, onRejected, onReReport }: { v: Validated; used: ReturnType<typeof usedRecord>; report: { state: string; hash: `0x${string}`; message?: string } | null; rejected: boolean; localJob: string | null; analysis: ReturnType<typeof analyze> | null; onSubmitted: (h: `0x${string}`) => void; onRejected: () => void; onReReport: () => void }) {
  const view = useView();
  const { tx, data } = val;
  const accountOk = view.connected && view.account?.toLowerCase() === val.from;
  const url = (h: string) => explorerTxUrl(tx.chainId, h);
  // Base: test-run from the reviewed sender and set an explicit gas limit below the 2^24 cap before the wallet opens.
  const needGas = needsHandoffGas(tx.chainId) && !val.problems.length && !used;
  const [gasPrep, setGasPrep] = useState<HandoffGas | null>(null);
  const [gasTry, setGasTry] = useState(0);
  useEffect(() => {
    if (!needGas) return;
    let live = true;
    setGasPrep(null);
    prepareHandoffGas(readClient(tx.chainId).client, val.from, tx).then(
      (r) => live && setGasPrep(r),
      (e) => live && setGasPrep({ ok: false, message: `Could not test-run it on ${chainLabel(tx.chainId)}: ${(e as Error).message?.split('\n')[0] ?? 'unknown error'}. Nothing can be signed until it runs.` }),
    );
    return () => {
      live = false;
    };
  }, [needGas, tx, val.from, gasTry]);
  const signTx = needGas ? (gasPrep?.ok ? { ...tx, gas: gasPrep.gas } : null) : tx;
  return (
    <div className="w-split w-split--wide">
      <Section n="01" title="Check it">
        <div className="w-stack">
          {val.problems.length ? (
            <div className="w-stack" data-testid="handoff-problems">
              {val.problems.map((p) => (
                <Note key={p} k="Refused" tone="warn">
                  {PROBLEM_TEXT[p]}
                </Note>
              ))}
              <Note k="Not signable">Nothing can be signed for this job here.</Note>
            </div>
          ) : used ? (
            <div className="w-stack" data-testid="handoff-used">
              <p className="w-row">
                <Stamp kind="pending" size="sm" detail="already signed" /> This job was already signed on this device. A second signature is refused.
              </p>
              <p className="om-data">
                {used.txHash} {url(used.txHash) ? <ExtLink href={url(used.txHash)!}>Explorer</ExtLink> : null}
              </p>
              <div>
                <Button variant="outline" size="sm" onClick={onReReport}>
                  Tell the extension again
                </Button>
              </div>
            </div>
          ) : rejected && !localJob ? (
            <Note k="Rejected">You said no. We told the extension; nothing was signed.</Note>
          ) : !view.connected ? (
            <Note k="Connect wallet" tone="warn">Connect the wallet {val.from} with “Connect wallet” at the top of this page. Nothing has been sent.</Note>
          ) : !accountOk ? (
            <Note k="Wrong account" tone="warn">
              Your wallet is {view.account}. This transaction must be sent from {val.from}. Switch accounts in your wallet; this page refuses any other sender.
            </Note>
          ) : view.walletChainId !== tx.chainId ? (
            <ErrorState code="unsupported_network" params={errorParams({ chainId: view.walletChainId ?? undefined, expected: chainLabel(tx.chainId) })} onAction={(a) => (a === 'switchNetwork' ? void walletController().switchNetwork(tx.chainId).catch(() => undefined) : undefined)} detail={`Your wallet is on ${chainLabel(view.walletChainId)}; this transaction is for ${chainLabel(tx.chainId)}.`} />
          ) : null}
          {needGas && !gasPrep ? (
            <p className="w-fresh" role="status" data-testid="handoff-gas-checking">
              Test-running it on {chainLabel(tx.chainId)} from {val.from}…
            </p>
          ) : null}
          {needGas && gasPrep && !gasPrep.ok ? (
            <div className="w-stack" data-testid="handoff-gas-failed">
              <Note k="Not signable" tone="warn">
                {gasPrep.message}
              </Note>
              <div>
                <Button variant="outline" size="sm" onClick={() => setGasTry((n) => n + 1)}>
                  Test again
                </Button>
              </div>
            </div>
          ) : null}
          {localJob && !used && !val.problems.length && accountOk && signTx ? (
            <TxFlow
              jobId={localJob}
              kind="handoff"
              tx={signTx}
              material={txMaterial(val.from, tx)}
              action={data.summary || 'Extension transaction'}
              values={{
                origin: 'OMEGA extension (handoff)',
                account: val.from,
                chain: chainLabel(tx.chainId),
                recipient: tx.to,
                amount: tx.value === 0n ? '0 ETH (no value sent)' : `${formatUnits(tx.value, 18)} ETH`,
                balanceChange: tx.value === 0n ? [] : [{ label: '− ETH', value: formatUnits(tx.value, 18) }],
                permissions: grantedPermissions(analysis),
                feeProvider: 'As reviewed in the extension',
                feeNetwork: 'Network fee, shown in your wallet',
                feeOmega: 'As reviewed in the extension',
                slippage: 'Not applicable',
                minReceived: 'Not applicable',
                expiresAt: data.expiresAt,
              }}
              onSubmitted={onSubmitted}
              onRejected={onRejected}
            />
          ) : null}
          {report ? (
            <Note k={report.state === 'failed' ? 'Report failed' : 'Reported'} tone={report.state === 'failed' ? 'warn' : 'plain'}>
              <span data-testid="handoff-report">
                {report.state === 'failed' ? report.message : report.state === 'duplicate' ? 'The extension already knew about it.' : 'The extension saved it and will keep track of it.'} {report.hash}
              </span>
            </Note>
          ) : null}
          {view.env && (needsHandoffGas(tx.chainId) ? view.env !== 'mainnet' : ENV_INFO[view.env].chainId !== tx.chainId && canonicalBridgeDeployment(ENV_INFO[view.env].chainId)?.l1ChainId !== tx.chainId) ? <Note k="Environment">This app is set to {ENV_INFO[view.env].label}. Signing needs the {needsHandoffGas(tx.chainId) ? 'Mainnet environment' : `environment for chain ${tx.chainId}`} (Settings).</Note> : null}
        </div>
      </Section>
      <Section n="02" title="What you are signing">
        <RuledList dense>
          <Row label="Extension job" value={data.jobId} />
          <Row label="From" value={val.from} />
          <Row label="To" value={tx.to} />
          <Row label="Value (wei)" value={tx.value.toString()} />
          <Row label="Chain" value={chainLabel(tx.chainId)} />
          <Row label="Payload commitment" value={val.commitment} hint=" · keccak(chainId, to, value, keccak(data))" />
          {needGas ? <Row label="Gas limit" value={gasPrep?.ok ? `${gasPrep.gas} (estimate ${gasPrep.estimate}, below the ${chainLabel(tx.chainId)} cap)` : 'Not set yet'} unknown={!gasPrep?.ok} /> : null}
          <Row label="Reviewed digest (extension)" value={data.reviewedDigest || 'none'} unknown={!data.reviewedDigest} />
        </RuledList>
        {analysis ? <AnalysisView report={analysis} source="Local analyzer (independent of the extension)" /> : null}
        <details>
          <summary className="om-micro">Calldata ({(tx.data.length - 2) / 2} bytes)</summary>
          <pre className="w-pre">{tx.data}</pre>
        </details>
      </Section>
    </div>
  );
}

