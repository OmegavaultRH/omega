/**
 * Shared review step for vault actions (link a device, recovery, protected liquidity): every step goes through the
 * same path as other Omega writes: openReview → TxFlow (write gate, live acknowledgement, decoded safety checks) plus
 * the local transaction analyzer (screening). The connected wallet only sends; it pays the network fee.
 */
import type { ReviewValues } from '@omega/design';
import type { AnalysisReport } from '@omega/security';
import type { Material } from '@omega/domain';
import { useEffect, useRef } from 'react';
import { TxFlow } from './TxFlow.tsx';
import { AutoSend, SENT_STATES } from './AutoSend.tsx';
import { useJobs } from '../app/hooks.ts';
import { AnalysisView } from './Findings.tsx';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { readClient } from '../data/clients.ts';
import { txMaterial } from '../flows/vault.ts';
import { screenVaultTx, type VaultCheck } from '../flows/vaultActions.ts';
import type { BuiltTx } from '../flows/swap.ts';
import type { Environment } from '../state/settings.ts';

export interface VaultStep {
  jobId: string;
  tx: BuiltTx;
  material: Material;
  title: string;
  checks: VaultCheck[];
  analysis: AnalysisReport;
  values: ReviewValues;
}

export async function prepareVaultStep(i: {
  account: `0x${string}`;
  env: Environment;
  tx: BuiltTx;
  title: string;
  summary: string;
  recipient: `0x${string}`;
  checks: VaultCheck[];
  intent?: Parameters<typeof screenVaultTx>[2];
  kind?: 'vault_action' | 'vault_deposit';
  values: Omit<ReviewValues, 'origin' | 'account' | 'chain' | 'feeProvider' | 'feeNetwork' | 'slippage' | 'expiresAt'> & Partial<ReviewValues>;
}): Promise<VaultStep> {
  const material = txMaterial(i.account, i.tx, { recipient: i.recipient.toLowerCase() as `0x${string}` });
  const block = await readClient(i.tx.chainId).client.getBlockNumber();
  const job = openReview(jobs(), { kind: i.kind ?? 'vault_action', material, meta: { title: i.title.slice(0, 120), route: '/vaults', summary: i.summary.length > 300 ? `${i.summary.slice(0, 299)}…` : i.summary, environment: i.env }, simulatedAtBlock: block });
  const chain = i.tx.chainId === 31337 ? `Local devnet ${i.tx.chainId}` : `Robinhood Chain ${i.tx.chainId}`;
  return {
    jobId: job.job.id,
    tx: i.tx,
    material,
    title: i.title,
    checks: i.checks,
    analysis: screenVaultTx(i.account, i.tx, i.intent),
    values: {
      origin: 'Omega web (this page)',
      account: i.account,
      chain,
      feeProvider: 'Not applicable',
      feeNetwork: i.tx.chainId === 31337 ? 'Local devnet gas (no value)' : 'Network fee, paid by your wallet',
      slippage: 'Not applicable',
      expiresAt: Date.now() + 15 * 60_000,
      ...i.values,
    } as ReviewValues,
  };
}

export function VaultStepReview({ step, kind = 'vault_action', onSubmitted, onClose }: { step: VaultStep; kind?: 'vault_action' | 'vault_deposit'; onSubmitted?: () => void; onClose: () => void }) {
  return (
    <TxFlow key={step.jobId} jobId={step.jobId} kind={kind} tx={step.tx} material={step.material} action={step.title} checks={step.checks} values={step.values} onSubmitted={() => onSubmitted?.()} onClose={onClose}>
      <AnalysisView report={step.analysis} source="Local analyzer" />
    </TxFlow>
  );
}

/**
 * The same step without the review screen (owner 2026-12-18: "just sign the tx, no long text"): the wallet opens at
 * once. The decoded checks still gate it: if any fails, nothing is sent and onStopped says why.
 */
export function VaultStepAuto({ step, sentText, onSubmitted, onStopped }: { step: VaultStep; sentText: string; onSubmitted?: () => void; onStopped: (message: string) => void }) {
  const st = useJobs().find((j) => j.job.id === step.jobId)?.job.state;
  const sent = !!st && SENT_STATES.has(st);
  const told = useRef(false);
  useEffect(() => {
    if (!sent || told.current) return;
    told.current = true;
    onSubmitted?.();
  }, [sent]); // eslint-disable-line react-hooks/exhaustive-deps
  const failed = step.checks.find((c) => !c.ok);
  useEffect(() => {
    if (failed) onStopped(`Stopped before sending: ${failed.label}. Nothing was sent.`);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="w-stack" data-testid="vault-step-auto">
      <p className="w-fresh" role="status">{sent ? sentText : 'Confirm in your wallet…'}</p>
      {!sent && !failed ? <AutoSend key={step.jobId} jobId={step.jobId} kind="vault_action" step={{ tx: step.tx, material: step.material, checks: step.checks }} onStopped={onStopped} /> : null}
    </div>
  );
}
