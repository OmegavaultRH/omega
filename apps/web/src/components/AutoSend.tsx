import { useEffect, useRef, useState } from 'react';
import { useFeedback } from '@omega/design';
import { Note } from '../app/ui.tsx';
import { getReadableChain } from '@omega/chain';
import { useJobs, useSettings, useWallet } from '../app/hooks.ts';
import { walletController } from '../state/app.ts';
import { jobs } from '../jobs/jobStore.ts';
import { authorizeAndSubmit } from '../flows/execute.ts';
import { evaluateWrite, withVaultGas, type WriteKind } from '../flows/writeGate.ts';
import { walletPort } from './TxFlow.tsx';

/** What AutoSend needs from a prepared step (swap steps, sends). */
export interface AutoStep {
  tx: Parameters<typeof authorizeAndSubmit>[3];
  material: Parameters<typeof authorizeAndSubmit>[2];
  checks: readonly { ok: boolean }[];
}

/**
 * Sends one step to the wallet as soon as it may: the same checks as before (transaction matches the price, right chain
 * and account, job still unsent), only without a review screen. The wallet still asks the user to confirm.
 */
/**
 * The network the wallet was on before an automatic switch: after the last step is sent (or declined), the wallet
 * is switched back to it (owner 2026-12-17: "switch automatically, and then switch back").
 */
let homeChain: number | null = null;
function switchBackHome() {
  const home = homeChain;
  homeChain = null;
  if (home !== null) void walletController().switchNetwork(home).catch(() => undefined);
}

/** Job states after the wallet signed: a normal send ('submitted' →), or a bridge ('source_submitted' →). */
export const SENT_STATES: ReadonlySet<string> = new Set(['submitted', 'confirming', 'finalized', 'source_submitted', 'source_finalized', 'relaying', 'destination_submitted', 'destination_finalized', 'claim_required']);

/** `quiet`: the caller draws its own progress; only problems (wrong network, mismatch) are shown here. */
/** `last`: no later step follows, so the wallet may be switched back to where it was. */
/** `agentWallet`: agent wallet writes name the wallet the page checked (writeGate agentWalletTxRule). */
export function AutoSend({ jobId, kind, step, waiting = false, quiet = false, last = true, agentWallet, onStopped }: { jobId: string; kind: WriteKind; step: AutoStep; waiting?: boolean; quiet?: boolean; last?: boolean; agentWallet?: string; onStopped: (message: string) => void }) {
  const s = useSettings();
  const w = useWallet();
  const all = useJobs();
  const { toast } = useFeedback();
  const fired = useRef(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const rec = all.find((j) => j.job.id === jobId);
  const st = rec?.job.state;
  // Vault transactions on Base carry an explicit gas limit below the network cap (the write gate checks it).
  const tx = withVaultGas(kind, step.tx);
  const gate = evaluateWrite({ kind, environment: s.environment, txChainId: step.tx.chainId, wallet: { connected: w.status === 'connected', chainId: w.chainId }, liveAck: true, tx, ...(agentWallet ? { agentWallet } : {}) });
  const checksOk = step.checks.every((c) => c.ok);
  const block = gate.allowed ? null : gate.block;
  // Wrong network (e.g. a bridge from Ethereum while the wallet is on Robinhood Chain): ask the wallet to switch by
  // itself, once. Once it has switched, the send below goes ahead. If the user declines, the button stays.
  const autoSwitched = useRef(false);
  const chainName = getReadableChain(step.tx.chainId)?.name ?? `chain ${step.tx.chainId}`;
  useEffect(() => {
    if (autoSwitched.current || waiting || st !== 'review' || block !== 'wrong_network' || !checksOk) return;
    autoSwitched.current = true;
    if (homeChain === null && w.chainId !== null && w.chainId !== undefined) homeChain = Number(w.chainId);
    setSwitching(`Switch your wallet to ${chainName}…`);
    walletController()
      .switchNetwork(step.tx.chainId)
      .then(
        () => setSwitching(null),
        (e: unknown) => setSwitching((e as { code?: unknown }).code === 4001 ? `You didn’t switch. Nothing was sent.` : `Could not switch: ${(e as Error).message?.slice(0, 160) ?? 'unknown error'}`),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [block, waiting, st, checksOk]);
  useEffect(() => {
    if (fired.current || waiting || st !== 'review' || !gate.allowed || !checksOk) return;
    fired.current = true;
    void (async () => {
      const r = await authorizeAndSubmit(jobs(), jobId, step.material, tx, walletPort());
      if (r.status !== 'submitted' || last) switchBackHome();
      if (r.status === 'rejected') onStopped('You said no in your wallet. Nothing was sent.');
      else if (r.status === 'blocked' || r.status === 'failed') onStopped(r.message);
      else {
        jobs().patchMeta(jobId, { environment: s.environment, liveAck: true });
        // A bridge shows its own progress card (and an Arrived popup); a plain send gets the Sent popup.
        if (kind !== 'bridge') toast({ key: `tx:${jobId}`, title: 'Sent', body: 'Confirming. Usually takes a second or two.', stamp: 'pending' });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st, gate.allowed, checksOk, waiting]);
  if (!checksOk) {
    return (
      <Note k="Doesn’t match" tone="warn">
        The transaction doesn’t match the price you saw, so we stopped it. Nothing was sent.
      </Note>
    );
  }
  if (!gate.allowed && st === 'review' && block === 'wrong_network' && switching?.startsWith('Switch your wallet')) {
    return (
      <Note k="Switching network" tone="plain">
        Your wallet asks to switch to {chainName}. Approve it and the transaction opens right after. Your wallet switches back when it’s sent.
      </Note>
    );
  }
  if (!gate.allowed && st === 'review') {
    return (
      <Note k={gate.label} tone="plain">
        {gate.reason}
        {gate.block === 'wrong_network' ? (
          <>
            {' '}
            <button
              type="button"
              className="om-linkbtn"
              data-testid="switch-network"
              onClick={() => {
                setSwitching('Check your wallet…');
                walletController()
                  .switchNetwork(step.tx.chainId)
                  .then(
                    () => setSwitching(null),
                    (e: unknown) => setSwitching(`Could not switch: ${(e as Error).message?.slice(0, 160) ?? 'unknown error'}`),
                  );
              }}
            >
              Switch wallet to {chainName}
            </button>
          </>
        ) : null}
        {switching ? <span className="om-micro"> {switching}</span> : null}
      </Note>
    );
  }
  if (quiet) return null;
  const word = st && SENT_STATES.has(st) ? 'Sent. Waiting for the network…' : st === 'failed' || st === 'dropped' ? (rec?.job.error?.message ?? 'It did not go through. Nothing more was sent.') : 'Confirm in your wallet…';
  return (
    <p className="sw-empty__t" role="status" data-testid="tx-status" data-state={st}>
      {st === 'failed' || st === 'dropped' ? null : <span className="sw-spin" aria-hidden="true" />} {word}
    </p>
  );
}

