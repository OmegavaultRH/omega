/**
 * The one place a transaction is authorized: TxReview + write gate + (mainnet) live acknowledgement + wallet
 * request. Everything re-checks: job still in review, digest of what was shown, chain/account binding.
 */
import { useState, type ReactNode } from 'react';
import { ErrorState, Stamp, TxReview, useFeedback, type MaterialChange, type ReviewValues } from '@omega/design';
import { explorerTxUrl, getReadableChain } from '@omega/chain';
import type { Material } from '@omega/domain';
import { evaluateWrite, type WriteKind } from '../flows/writeGate.ts';
import { authorizeAndSubmit, type WalletPort } from '../flows/execute.ts';
import { withVaultGas } from '../flows/writeGate.ts';
import type { BuiltTx, ReviewCheck } from '../flows/swap.ts';
import { jobs } from '../jobs/jobStore.ts';
import { walletController } from '../state/app.ts';
import { useSettings, useWallet, useJobs } from '../app/hooks.ts';
import { ErrorDetail, ExtLink, JOB_STATE_WORD, Note, shortHex, useRecovery } from '../app/ui.tsx';
import { navigate } from '../lib/router.ts';

export interface TxFlowProps {
  jobId: string;
  kind: WriteKind;
  tx: BuiltTx;
  material: Material;
  action: string;
  values: ReviewValues;
  checks?: readonly ReviewCheck[];
  onRequote?: () => void;
  onClose?: () => void;
  /** Called once with the hash the wallet returned (after the job moved to submitted). */
  onSubmitted?: (txHash: `0x${string}`) => void;
  /** Called when the user rejects here or in the wallet. */
  onRejected?: () => void;
  children?: ReactNode;
  /** One-screen layout (swap): fewer visible review rows, shorter acknowledgement. */
  compact?: boolean;
  /** Something important changed since the user looked (e.g. a re-quote made the minimum worse). */
  materialChanges?: readonly MaterialChange[];
  onReviewed?: () => void;
}

/** The connected wallet as the submit port (also used by one-click swap). */
export function walletPort(): WalletPort {
  const c = walletController();
  return {
    binding: () => c.binding(),
    send: (b, tx) => {
      const s = c.session();
      if (!s) throw new Error('No wallet session.');
      return s.sendTransaction(b, tx);
    },
  };
}

export function TxFlow(p: TxFlowProps) {
  const s = useSettings();
  const w = useWallet();
  const all = useJobs();
  const { toast } = useFeedback();
  const [ack, setAck] = useState(false);
  const [signing, setSigning] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<null | { kind: 'rejected' } | { kind: 'blocked' | 'failed'; message: string; detail?: string }>(null);
  const rec = all.find((j) => j.job.id === p.jobId);
  // Vault transactions on Base carry an explicit gas limit below the network cap (the write gate checks it).
  const tx = withVaultGas(p.kind, p.tx);
  const gate = evaluateWrite({ kind: p.kind, environment: s.environment, txChainId: p.tx.chainId, wallet: { connected: w.status === 'connected', chainId: w.chainId }, liveAck: ack, tx });
  const needsAck = evaluateWrite({ kind: p.kind, environment: s.environment, txChainId: p.tx.chainId, wallet: { connected: true, chainId: p.tx.chainId }, liveAck: true, tx }).allowed && p.tx.chainId !== 31337;
  const checksOk = (p.checks ?? []).every((c) => c.ok);
  const recovery = useRecovery(p.onRequote, { reviewAgain: () => setOutcome(null), dismiss: () => p.onClose?.() });

  if (!rec) return <Note k="Review">This review is gone. Please start again.</Note>;
  const st = rec.job.state;

  if (outcome?.kind === 'rejected' || st === 'rejected') {
    return (
      <div className="w-stack" data-testid="tx-rejected">
        <ErrorState code="user_rejected" onAction={recovery} detail={rec.meta.endedReason ?? 'You said no in your wallet. Nothing was signed or sent. (EIP-1193 error 4001)'} />
        <Note k="Job">
          {rec.job.id} · rejected · nothing was sent. A new attempt needs a fresh quote and a new review.
        </Note>
      </div>
    );
  }
  if (st !== 'review' && st !== 'authorizing') {
    const h = rec.job.txHash ?? rec.job.sourceTxHash;
    const url = h ? explorerTxUrl(rec.job.material.chainId, h) : undefined;
    const confirmed = st === 'confirming' || st === 'finalized';
    const block = rec.job.confirmedBlock ? Number(rec.job.confirmedBlock).toLocaleString('en-US') : undefined;
    return (
      <div className={`w-stack w-txstatus is-${confirmed ? 'done' : st === 'failed' ? 'failed' : 'waiting'}`} data-testid="tx-status" data-state={st}>
        <p className="w-row w-txstatus__h">
          <Stamp kind={confirmed ? 'final' : st === 'failed' || st === 'dropped' ? 'unknown' : 'pending'} detail={confirmed ? (block ? `block ${block}` : 'done') : (JOB_STATE_WORD[st] ?? st)} />
          <b>{rec.meta.title}</b>
        </p>
        {confirmed ? (
          <p className="w-txstatus__t" data-testid="tx-confirmed">
            Done. It went through{block ? ` in block ${block}` : ''} and your balances are updated.{st === 'finalized' ? ' Settled on Ethereum too.' : ''}
          </p>
        ) : st === 'submitted' ? (
          <p className="w-txstatus__t">Sent. Waiting for the network to include it, usually a second or two.</p>
        ) : null}
        {rec.job.error ? <Note k="Error" tone="warn">{rec.job.error.message}</Note> : null}
        {h ? (
          <p className="w-txstatus__hash om-data">
            {shortHex(h)} {url ? <ExtLink href={url}>View on explorer</ExtLink> : <span className="om-micro">test network · no explorer</span>}
          </p>
        ) : null}
      </div>
    );
  }

  const chainName = getReadableChain(p.tx.chainId)?.name ?? `chain ${p.tx.chainId}`;
  // The confirmation box is not a missing review field: the signer is known, Authorize just waits for the tick.
  const ackOnly = !gate.allowed && gate.block === 'live_ack_required';
  const gateIfAcked = ackOnly ? evaluateWrite({ kind: p.kind, environment: s.environment, txChainId: p.tx.chainId, wallet: { connected: w.status === 'connected', chainId: w.chainId }, liveAck: true, tx }) : gate;
  const signingMethod = gateIfAcked.allowed && checksOk ? (gateIfAcked.mode === 'local_devnet' ? `Your wallet · test network ${p.tx.chainId}` : `Your wallet · ${chainName}`) : undefined;
  const blockedReason = ackOnly && gateIfAcked.allowed && checksOk ? 'Tick the box above to approve.' : undefined;
  const switchNetwork = async () => {
    setSwitching('Check your wallet…');
    try {
      await walletController().switchNetwork(p.tx.chainId);
      setSwitching(null);
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      setSwitching(code === 'user_rejected' || code === 4001 ? 'You said no to switching networks in your wallet. Nothing was sent.' : `Could not switch: ${(e as Error).message?.slice(0, 160) ?? 'unknown error'}`);
    }
  };
  const authorize = async () => {
    if (!gate.allowed || !checksOk) return;
    setSigning(true);
    const r = await authorizeAndSubmit(jobs(), p.jobId, p.material, tx, walletPort());
    setSigning(false);
    if (r.status === 'rejected') {
      setOutcome({ kind: 'rejected' });
      p.onRejected?.();
    }
    else if (r.status === 'blocked') setOutcome({ kind: 'blocked', message: r.message });
    else if (r.status === 'failed') setOutcome({ kind: 'failed', message: r.message, ...(r.detail ? { detail: r.detail } : {}) });
    else {
      jobs().patchMeta(p.jobId, { environment: s.environment, ...(needsAck ? { liveAck: true } : {}) });
      p.onSubmitted?.(r.txHash);
      toast({ key: `tx:${p.jobId}`, title: 'Sent', body: 'Confirming. Usually takes a second or two.', stamp: 'pending' });
    }
  };
  return (
    <div className="w-stack" data-testid="tx-flow">
      {!gate.allowed && !ackOnly ? (
        <Note k={gate.label} tone="plain">
          You can’t approve this yet: {gate.reason}
          {gate.block === 'wrong_network' ? (
            <button type="button" className="om-linkbtn" data-testid="switch-network" onClick={() => void switchNetwork()}>
              Switch wallet to {chainName}
            </button>
          ) : null}
          {switching ? <span className="om-micro"> {switching}</span> : null}
          {gate.block === 'wrong_environment' && p.tx.chainId === 31337 ? (
            <button type="button" className="om-linkbtn" onClick={() => navigate('/settings#environment')}>
              Change network in Settings
            </button>
          ) : null}
        </Note>
      ) : null}
      {!checksOk ? (
        <Note k="Doesn’t match" tone="warn">
          The transaction doesn’t match the price you saw, so we stopped it. Nothing was sent.
        </Note>
      ) : null}
      {outcome && 'message' in outcome ? (
        <>
          <Note k={outcome.kind === 'blocked' ? 'Blocked' : 'Failed'} tone="warn">
            {outcome.message}
          </Note>
          <ErrorDetail detail={outcome.detail} />
        </>
      ) : null}
      {rec.meta.interrupted ? <ErrorState code="interrupted" onAction={recovery} detail="This page closed while the wallet request was open. Check the wallet and Activity before trying again; nothing is re-sent automatically." /> : null}
      <TxReview
        action={p.action}
        {...p.values}
        signingMethod={signingMethod}
        onReject={() => {
          jobs().dispatch(p.jobId, { type: 'USER_REJECTED' });
          p.onRejected?.();
          p.onClose?.();
        }}
        onAuthorize={() => void authorize()}
        signing={signing || st === 'authorizing'}
        {...(p.onRequote ? { onRequote: p.onRequote } : {})}
        {...(p.compact ? { compact: true } : {})}
        {...(blockedReason ? { blockedReason } : {})}
        {...(p.materialChanges?.length ? { materialChanges: p.materialChanges } : {})}
        {...(p.onReviewed ? { onReviewed: p.onReviewed } : {})}
      >
        {p.checks?.length && !p.compact ? (
          <details className="w-checks" open={!checksOk}>
            <summary className="om-micro">
              Safety checks · {p.checks.filter((c) => c.ok).length}/{p.checks.length} match
            </summary>
            <ul>
              {p.checks.map((c) => (
                <li key={c.label} className="w-row">
                  <span className={`om-stamp om-stamp--sm om-stamp--${c.ok ? 'final' : 'unknown'}`}>{c.ok ? 'Matches' : 'Does not match'}</span>
                  <span>{c.label}</span>
                  <span className="om-data om-muted">{c.detail}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {needsAck ? (
          <label className="w-check w-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="live-ack" />
            {p.compact ? (
              <span>
                <b>This is a real transaction on {chainName}.</b> I approve it in my own wallet and it can’t be undone.
              </span>
            ) : (
              <span>
                <b>I understand this is a live transaction on {chainName}.</b> My own wallet approves it, it moves real money, and it can’t be undone. Omega never holds or forwards my money.
              </span>
            )}
          </label>
        ) : null}
        {p.children}
      </TxReview>
    </div>
  );
}
