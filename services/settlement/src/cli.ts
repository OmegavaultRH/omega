/**
 * Settlement CLI (never signs, never submits).
 *   node src/cli.ts run          compute snapshots for every closed, final epoch; write bundles to SETTLEMENT_OUT_DIR
 *   node src/cli.ts reconcile    read contract views at the finalized block and record discrepancies
 *   node src/cli.ts eligibility  print time-weighted weights for an epoch (EPOCH=<n>) from indexed HoodLock data
 *   node src/cli.ts buyback      propose one bounded $LOCK buyback per market asset from the deployed buyback add-on
 *                                (QuoterV2 + executor TWAP floor); prints unsigned executeBuyback calldata for the keeper
 *   node src/cli.ts cron         scheduled job (infra/railway/settlement): epochs (skipped while gated) → reconcile
 *                                (when deployed) → cross-check roots against SETTLEMENT_API_URL. One JSON summary line.
 *                                Exit 0 ok/gated/not deployed · 2 open discrepancies · 3 root mismatch with the API · 1 error.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, type Hex, type PublicClient } from 'viem';
import { requireChain, toViemChain } from '@omega/chain';
import { openDb, loadEconomicsDeployment, economicsDeploymentFrom, jsonReplacer, redactError } from '@omega/indexer';
import { OMEGA_DEPLOYMENTS } from '@omega/chain';
import { loadSettlementEnv, settlementConfigFromEnv, GatedError } from './config.ts';
import { runEpochJob, loadLockEvents, listSnapshots } from './epochs.ts';
import { compareRoots, parseApiEpochs } from './crosscheck.ts';
import { snapshotToJson } from './snapshot.ts';
import { runReconciliation } from './reconcile.ts';
import { computeEligibility } from './eligibility.ts';
import { planLiveBuybacks } from './buybackLive.ts';
import { recordProposal } from './buyback.ts';
import { omegaDeployment } from '@omega/chain';

const cmd = process.argv[2] ?? 'run';
const env = loadSettlementEnv();

async function main() {
  const db = openDb(env.OMEGA_DB_PATH);
  if (cmd === 'run') {
    const cfg = settlementConfigFromEnv(env);
    const res = runEpochJob(db, cfg, env.SETTLEMENT_FIRST_EPOCH);
    mkdirSync(env.SETTLEMENT_OUT_DIR, { recursive: true });
    for (const r of res) {
      if (r.status === 'not_final') continue;
      writeFileSync(join(env.SETTLEMENT_OUT_DIR, `epoch-${r.epoch}-${r.snapshot.snapshotHash.slice(2, 14)}.json`), snapshotToJson(r.snapshot));
    }
    console.log(JSON.stringify(res.map((r) => ({ epoch: r.epoch, status: r.status, ...(r.status !== 'not_final' ? { root: r.snapshot.root, snapshotHash: r.snapshot.snapshotHash } : { reason: r.reason }) })), jsonReplacer, 2));
  } else if (cmd === 'reconcile') {
    // Explicit file (local anvil) or the published deployments file for SETTLEMENT_CHAIN_ID.
    const published = OMEGA_DEPLOYMENTS[env.SETTLEMENT_CHAIN_ID];
    if (!env.SETTLEMENT_ECONOMICS_CONFIG && !published) throw new Error(`no economics deployment for chain ${env.SETTLEMENT_CHAIN_ID}: set SETTLEMENT_ECONOMICS_CONFIG or publish contracts/deployments/${env.SETTLEMENT_CHAIN_ID}/omega.json`);
    const d = env.SETTLEMENT_ECONOMICS_CONFIG ? loadEconomicsDeployment(env.SETTLEMENT_ECONOMICS_CONFIG) : economicsDeploymentFrom(published!);
    const chain = requireChain(d.chainId);
    const client = createPublicClient({ chain: toViemChain(chain), transport: http(env.SETTLEMENT_RPC_URL ?? chain.rpcUrls[0]) }) as PublicClient;
    const fin = await client.getBlock({ blockTag: 'finalized' });
    const found = await runReconciliation(db, client, d, fin.number);
    console.log(JSON.stringify({ block: fin.number, discrepancies: found }, jsonReplacer, 2));
  } else if (cmd === 'eligibility') {
    // Read-only analysis; works on live HoodLock data with any token (no settlement implied).
    const token = (process.env.TOKEN ?? env.SETTLEMENT_OMEGA_TOKEN) as Hex | undefined;
    if (!token) throw new Error('TOKEN=<address> required');
    const locker = (env.SETTLEMENT_LOCKER_ADDRESS ?? '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f') as Hex;
    const r = computeEligibility(loadLockEvents(db, env.SETTLEMENT_CHAIN_ID, locker), { epochOrigin: env.SETTLEMENT_EPOCH_ORIGIN, epochLength: env.SETTLEMENT_EPOCH_LENGTH, omegaToken: token }, BigInt(process.env.EPOCH ?? '0'));
    console.log(JSON.stringify({ epoch: r.epoch, start: r.start, end: r.end, accounts: r.weights.size, totalWeight: r.totalWeight, locksSeen: r.locksSeen, contributingLocks: r.contributingLocks.length, orphanEvents: r.orphanEvents }, jsonReplacer, 2));
  } else if (cmd === 'buyback') {
    const id = env.SETTLEMENT_CHAIN_ID;
    const executor = omegaDeployment(id, 'buybackExecutor');
    const adapter = omegaDeployment(id, 'buybackAdapter');
    const reserve = omegaDeployment(id, 'buybackReserve');
    if (!executor || !adapter || !reserve) throw new Error(`no buyback add-on for chain ${id}: publish contracts/deployments/${id}/economics.json (docs/economics/go-live.md)`);
    const chain = requireChain(id);
    const client = createPublicClient({ chain: toViemChain(chain), transport: http(env.SETTLEMENT_RPC_URL ?? chain.rpcUrls[0]) }) as PublicClient;
    const proposals = await planLiveBuybacks(client, { executor, adapter, reserve });
    for (const p of proposals) recordProposal(db, id, p);
    console.log(JSON.stringify(proposals, jsonReplacer, 2));
  } else if (cmd === 'cron') {
    const summary: Record<string, unknown> = { job: 'settlement-cron', chainId: env.SETTLEMENT_CHAIN_ID, at: new Date().toISOString() };
    let exit = 0;
    try {
      const cfg = settlementConfigFromEnv(env);
      const res = runEpochJob(db, cfg, env.SETTLEMENT_FIRST_EPOCH);
      mkdirSync(env.SETTLEMENT_OUT_DIR, { recursive: true });
      for (const r of res) if (r.status !== 'not_final') writeFileSync(join(env.SETTLEMENT_OUT_DIR, `epoch-${r.epoch}-${r.snapshot.snapshotHash.slice(2, 14)}.json`), snapshotToJson(r.snapshot));
      summary.epochs = { status: 'ran', computed: res.filter((r) => r.status !== 'not_final').length, notFinal: res.filter((r) => r.status === 'not_final').length };
    } catch (e) {
      if (!(e instanceof GatedError)) throw e;
      summary.epochs = { status: 'gated', reason: e.message };
    }
    const published = OMEGA_DEPLOYMENTS[env.SETTLEMENT_CHAIN_ID];
    if (env.SETTLEMENT_ECONOMICS_CONFIG || published) {
      const d = env.SETTLEMENT_ECONOMICS_CONFIG ? loadEconomicsDeployment(env.SETTLEMENT_ECONOMICS_CONFIG) : economicsDeploymentFrom(published!);
      const chain = requireChain(d.chainId);
      const client = createPublicClient({ chain: toViemChain(chain), transport: http(env.SETTLEMENT_RPC_URL ?? chain.rpcUrls[0]) }) as PublicClient;
      const fin = await client.getBlock({ blockTag: 'finalized' });
      const found = await runReconciliation(db, client, d, fin.number);
      summary.reconcile = { status: 'ran', block: fin.number.toString(), discrepancies: found.length };
      if (found.length) exit = 2;
    } else summary.reconcile = { status: 'not_deployed' };
    if (env.SETTLEMENT_API_URL) {
      const res = await fetch(`${env.SETTLEMENT_API_URL.replace(/\/$/, '')}/epochs?chain=${env.SETTLEMENT_CHAIN_ID}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`API /epochs answered HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > 16 * 1024 * 1024) throw new Error('API /epochs response is larger than 16 MiB');
      const cmp = compareRoots(listSnapshots(db, { chainId: env.SETTLEMENT_CHAIN_ID }), parseApiEpochs(JSON.parse(text)));
      summary.crosscheck = cmp;
      if (cmp.mismatches.length) exit = 3;
    }
    console.log(JSON.stringify(summary, jsonReplacer));
    process.exitCode = exit;
  } else throw new Error(`unknown command ${cmd}`);
}
main().catch((e) => {
  // viem errors embed the full RPC URL (often carrying an API key): redact before printing.
  console.error(`settlement: ${redactError(e)}`);
  process.exit(1);
});
