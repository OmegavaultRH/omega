/**
 * Vault activation through OmegaVaultFactoryStaged (Base: one transaction may use at most 2^24 gas, and checking both
 * ML-DSA-65 proofs at once needs more). Two wallet transactions from the creator account, shown as two steps:
 *   1. submitProof(device)   — records the device key's proof;
 *   2. submitProof(recovery) — records the backup key's proof and creates the vault.
 * Both proofs were signed when the vault was set up (wordsVault.ts), bound to the creator, and are kept with the record,
 * so each step is one click. Progress is read from the factory (stageOf), never from this browser: closing the page
 * between the steps loses nothing, and the next visit offers the step still missing. An unfinished set-up can be
 * cancelled (cancelStage) and expires one day after its first step.
 */
import { useEffect, useState } from 'react';
import { Button, ErrorState } from '@omega/design';
import { buildCancelStageTx, buildSubmitProofTx, checkStagedFactoryTx, nextStagedRole, readStage, stagedVaultFactoryFor, type StagedRole, type StagedVaultParams, type StageState } from '@omega/chain';
import { Note, useRecovery } from '../app/ui.tsx';
import { useJobs, useView } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { txMaterial, vaultNetworkName, type VaultRecord } from '../flows/vault.ts';
import { fromHex } from '../vault/wordsVault.ts';
import { AutoSend, SENT_STATES } from './AutoSend.tsx';
import type { BuiltTx } from '../flows/swap.ts';
import type { Material } from '@omega/domain';

type Pending = { jobId: string; tx: BuiltTx; material: Material; checks: { label: string; ok: boolean; detail: string }[]; what: StagedRole | 'cancel'; startRoles: number };

export function stagedParams(rec: VaultRecord): StagedVaultParams {
  return { deviceKeyHash: rec.deviceKeyHash as `0x${string}`, recoveryKeyHash: rec.recoveryKeyHash as `0x${string}`, challenge: rec.challengeHash as `0x${string}`, recoveryDelay: BigInt(rec.recoveryDelay), userSalt: rec.userSalt as `0x${string}` };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function StagedCreate({ rec, onChange }: { rec: VaultRecord; onChange?: () => void }) {
  const v = useView();
  const recovery = useRecovery();
  const all = useJobs();
  const [pending, setPending] = useState<Pending | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const factory = stagedVaultFactoryFor(rec.chainId);
  const creator = rec.creator as `0x${string}` | undefined;
  const params = stagedParams(rec);
  const stage = useQuery<StageState>(
    factory && creator ? `vault:stage:${rec.chainId}:${factory}:${creator}:${rec.id}` : null,
    async () => ({ data: await readStage(readClient(rec.chainId), factory!, creator!, params), source: readClient(rec.chainId).provider }),
    { refetchMs: 4_000, maxAgeMs: 3_000, timeoutMs: 10_000 },
  );
  const st = pending ? all.find((j) => j.job.id === pending.jobId)?.job.state : undefined;
  const sent = !!st && SENT_STATES.has(st);
  const confirmed = st === 'confirming' || st === 'finalized';
  // Once a sent step is confirmed, read the stage (and the vault) again; the next step opens from what the chain says.
  useEffect(() => {
    if (!confirmed) return;
    stage.refetch();
    onChange?.();
  }, [confirmed]); // eslint-disable-line react-hooks/exhaustive-deps
  const s = stage.data;
  // A confirmed step 1 or cancel hands over to the next step once the factory shows the change. A confirmed step 2 stays
  // here: the vault view replaces this panel as soon as it reads the new vault.
  useEffect(() => {
    if (!pending || !s || !confirmed || pending.what === 2) return;
    if (s.provenRoles !== pending.startRoles) setPending(null);
  }, [s?.provenRoles, confirmed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!factory) return <Note k="Create the vault">Vaults open on {vaultNetworkName(rec.chainId)} once Omega’s vault factory is deployed there.</Note>;
  if (!rec.proofs || !creator) return <Note k="Create the vault" tone="warn">This vault was set up without its two signed proofs, so it can’t be activated on {vaultNetworkName(rec.chainId)}. Create a new vault.</Note>;
  const net = `${vaultNetworkName(rec.chainId)} ${rec.chainId}`;
  if (!v.account || v.accountSource !== 'wallet') return <ErrorState code="disconnected" onAction={recovery} detail={`Connect wallet ${short(creator)} on ${net} to pay the small network fee. That wallet gets no control over the vault.`} />;
  const wrongWallet = v.account.toLowerCase() !== creator;

  const deviceDone = !!s?.device;
  const recoveryDone = !!s?.recovery;
  const next = s ? nextStagedRole(s) : null;

  const start = async (what: StagedRole | 'cancel') => {
    setErr(null);
    try {
      const p = rec.proofs!;
      const tx: BuiltTx =
        what === 'cancel'
          ? buildCancelStageTx({ factory, chainId: rec.chainId, params })
          : buildSubmitProofTx({ factory, chainId: rec.chainId, params, role: what, proof: what === 1 ? { publicKey: fromHex(p.device.publicKey), signature: fromHex(p.device.signature) } : { publicKey: fromHex(p.recovery.publicKey), signature: fromHex(p.recovery.signature) }, completes: what === 1 ? recoveryDone : deviceDone });
      const checks = checkStagedFactoryTx({ ...tx, chainId: rec.chainId }, what === 'cancel' ? { factory, chainId: rec.chainId, params, fn: 'cancelStage' } : { factory, chainId: rec.chainId, params, fn: 'submitProof', role: what });
      const material = txMaterial(v.account!, tx, { recipient: (rec.predicted ?? factory) as `0x${string}` });
      const block = await readClient(rec.chainId).client.getBlockNumber();
      const title = what === 'cancel' ? `Cancel the set-up of ${rec.label}` : what === 1 ? `Activate ${rec.label}: step 1 of 2 (device key)` : `Activate ${rec.label}: step 2 of 2 (backup key, creates the vault)`;
      const summary = what === 'cancel' ? `cancelStage → ${rec.predicted}` : `submitProof(${what === 1 ? 'device' : 'recovery'}) → ${rec.predicted}`;
      const job = openReview(jobs(), { kind: 'vault_action', material, meta: { title, route: '/vaults', summary, environment: v.env }, simulatedAtBlock: block });
      setPending({ jobId: job.job.id, tx, material, checks, what, startRoles: s?.provenRoles ?? 0 });
    } catch (x) {
      setErr((x as Error).message);
    }
  };

  const steps: [string, string, boolean][] = [
    ['Step 1 of 2 · Device key', 'Proves this browser’s key to Omega’s vault factory.', deviceDone],
    ['Step 2 of 2 · Backup key', 'Proves the key from your 24 words and creates the vault.', recoveryDone],
  ];
  const expires = s && s.expiresAt > 0n ? new Date(Number(s.expiresAt) * 1000) : null;

  return (
    <div className="w-stack" data-testid="vault-staged" data-stage={s ? s.provenRoles : 'loading'}>
      <p className="om-micro">Activate the vault on {vaultNetworkName(rec.chainId)}</p>
      <p className="w-step__d">Two transactions from your wallet {short(creator)}. Each one costs a small network fee and moves no money.</p>
      <ol className="w-steps">
        {steps.map(([t, d, done], i) => (
          <li key={t} className={`w-step ${done ? 'is-done' : next === i + 1 || (!next && !done) ? 'is-current' : 'is-todo'}`} data-testid={`vault-staged-step-${i + 1}`} data-done={done ? 'true' : 'false'}>
            <span className="w-step__n">{i + 1}</span>
            <div>
              <p className="w-step__t">{t}{done ? ' · done' : ''}</p>
              <p className="w-step__d">{d}</p>
            </div>
          </li>
        ))}
      </ol>
      {wrongWallet ? (
        <Note k="Use the wallet that set it up" tone="warn">
          Both keys signed for wallet {short(creator)}, so only it can send these steps. Switch your wallet to {short(creator)}.
        </Note>
      ) : null}
      {expires && !pending ? <p className="w-fresh" data-testid="vault-staged-expiry">Step 1 is saved until {expires.toLocaleString()}. After that, send it again.</p> : null}
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      {pending ? (
        <div className="w-stack" data-testid="vault-staged-sending">
          <p className="w-fresh" role="status">
            {sent ? (pending.what === 'cancel' ? 'Cancelling… ' : pending.what === 2 ? 'Creating your vault… it shows here once the network confirms.' : 'Step 1 sent. Step 2 opens once the network confirms.') : 'Confirm in your wallet…'}
          </p>
          {!sent ? <AutoSend key={pending.jobId} jobId={pending.jobId} kind="vault_action" step={{ tx: pending.tx, material: pending.material, checks: pending.checks }} quiet onStopped={(m) => (setPending(null), setErr(m))} /> : null}
          {st === 'failed' || st === 'dropped' ? (
            <div>
              <Button variant="quiet" onClick={() => (setPending(null), stage.refetch())}>
                Try again
              </Button>
            </div>
          ) : null}
        </div>
      ) : !s ? (
        <p className="w-fresh" role="status">{stage.error ? `Could not read the set-up from ${vaultNetworkName(rec.chainId)}: ${stage.error}` : 'Reading the set-up from the network…'}</p>
      ) : (
        <div className="w-row">
          {next ? (
            <Button variant="ink" arrow disabled={wrongWallet} onClick={() => void start(next)} data-testid={`vault-staged-send-${next}`}>
              {next === 1 ? 'Send step 1 of 2' : 'Send step 2 of 2'}
            </Button>
          ) : null}
          {s.provenRoles !== 0 ? (
            <Button variant="quiet" disabled={wrongWallet} onClick={() => void start('cancel')} data-testid="vault-staged-cancel">
              Cancel set-up
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
