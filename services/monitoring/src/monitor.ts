/**
 * Health probes and ops status (types in ./types.ts). Read-only: RPC probes use eth_blockNumber / getBlock only.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { keccak256, toHex } from 'viem';
import { z } from 'zod';
import { getChain, OMEGA_DEPLOYMENTS } from '@omega/chain';
import { sourceStatus, recentJobs, reorgCount, queryEvents, redactText, type Db, type IndexerRpc } from '@omega/indexer';
import type { DiscrepancyItem, Health, IndexerProbe, Incident, JobProbe, OpsStatus, RoleAssignment, RpcProbe, StatusPage, Diagnostic } from './types.ts';

// ---------------------------------------------------------------- RPC probe

export async function probeRpc(chainId: number, provider: string, rpc: IndexerRpc, now: () => number = () => Date.now()): Promise<RpcProbe> {
  const checkedAt = new Date(now()).toISOString();
  const name = getChain(chainId)?.name ?? String(chainId);
  const t0 = now();
  try {
    const id = await rpc.chainId();
    if (id !== chainId) return { chainId, name, provider, health: 'down', latencyMs: null, latestBlock: null, finalizedBlock: null, finalizedLagBlocks: null, finalizedLagSeconds: null, error: `RPC reports chain ${id}`, checkedAt };
    const latest = await rpc.getBlock('latest');
    const latencyMs = Math.round((now() - t0) / 2);
    const fin = await rpc.getBlock('finalized').catch(() => null);
    const lagB = latest && fin ? latest.number - fin.number : null;
    const lagS = latest && fin ? Number(latest.timestamp - fin.timestamp) : null;
    // A provider that cannot answer `finalized`, or reports finalized above latest, is not healthy: the indexer
    // stops (no_finalized) or would trust an inconsistent head.
    const inconsistent = lagB !== null && lagB < 0n;
    return {
      chainId,
      name,
      provider,
      health: latencyMs > 2000 || !fin || !latest || inconsistent ? 'degraded' : 'ok',
      latencyMs,
      latestBlock: latest?.number.toString() ?? null,
      finalizedBlock: fin?.number.toString() ?? null,
      finalizedLagBlocks: lagB?.toString() ?? null,
      finalizedLagSeconds: lagS,
      error: !fin ? 'finalized tag unavailable' : inconsistent ? 'finalized block is above latest (inconsistent provider)' : null,
      checkedAt,
    };
  } catch (e) {
    return { chainId, name, provider, health: 'down', latencyMs: null, latestBlock: null, finalizedBlock: null, finalizedLagBlocks: null, finalizedLagSeconds: null, error: redactText((e as Error).message).slice(0, 200), checkedAt };
  }
}

// ---------------------------------------------------------------- DB-derived probes

export function indexerProbes(db: Db, now = Date.now()): IndexerProbe[] {
  return sourceStatus(db).map((s) => {
    const jobs = recentJobs(db, { job: `indexer:${s.chainId}`, limit: 1 });
    const last = jobs[0];
    const lastOk = last?.status === 'ok' ? last : recentJobs(db, { job: `indexer:${s.chainId}`, limit: 20 }).find((j) => j.status === 'ok');
    const w = (lastOk?.details as { witness?: unknown } | null | undefined)?.witness;
    const lag = s.headBlock !== null ? (s.headBlock > s.checkpointBlock ? s.headBlock - s.checkpointBlock : 0n) : null;
    const age = (now - Date.parse(s.updatedAt)) / 1000;
    // Worst signal wins; an error is never masked by missing lag data.
    const signals: Health[] = ['ok'];
    if (lag === null) signals.push('unknown');
    if (last?.status === 'error') signals.push('degraded');
    if (age > 3 * 3600) signals.push('degraded');
    // Finalized head below our checkpoint: the provider's finalized tag went backwards (or it is lying).
    if (s.headBlock !== null && s.headBlock < s.checkpointBlock) signals.push('degraded');
    // G-R4: a run that fell back to latest-minus-depth indexed a head that is not known to be final.
    if (s.headSource === 'depth_fallback') signals.push('degraded');
    // G-R1: two providers disagreed about finalized data. One of them is lying or broken: page someone.
    if (last?.status === 'error' && /\[witness_mismatch\]/.test(last.error ?? '')) signals.push('down');
    const health = worst(signals);
    return {
      chainId: s.chainId,
      sourceId: s.id,
      health,
      checkpointBlock: s.checkpointBlock.toString(),
      headBlock: s.headBlock?.toString() ?? null,
      lagBlocks: lag?.toString() ?? null,
      lastRunAt: last?.finishedAt ?? last?.startedAt ?? null,
      lastRunStatus: last ? (last.status === 'running' ? null : last.status) : null,
      events: s.events,
      reorgs: reorgCount(db, s.chainId),
      headSource: s.headSource,
      witness: typeof w === 'string' ? w : null,
    };
  });
}

/** A job run older than this that has not finished is treated as stuck. */
export const STUCK_JOB_MS = 3_600_000;

export function jobProbes(db: Db, now = Date.now()): JobProbe[] {
  const since = new Date(now - 86_400_000).toISOString();
  const names = (db.prepare('SELECT DISTINCT job FROM job_runs ORDER BY job').all() as { job: string }[]).map((r) => r.job);
  return names.map((job) => {
    const runs = recentJobs(db, { job, limit: 200, sinceIso: since });
    const last = recentJobs(db, { job, limit: 1 })[0];
    const failures = runs.filter((r) => r.status === 'error').length;
    // A run still "running" long after it started crashed or is stuck: it never wrote an error, so flag it here.
    const stuck = last?.status === 'running' && now - Date.parse(last.startedAt) > STUCK_JOB_MS;
    const health: Health = last?.status === 'error' ? (job.startsWith('settlement:') ? 'down' : 'degraded') : failures > 2 || stuck ? 'degraded' : 'ok';
    return { job, health, lastStatus: last?.status ?? null, lastRunAt: last?.finishedAt ?? last?.startedAt ?? null, failuresLast24h: failures, lastError: last?.error ? redactText(last.error) : null };
  });
}

export function discrepancyItems(db: Db): DiscrepancyItem[] {
  const rows = db.prepare('SELECT * FROM discrepancies ORDER BY resolved ASC, detected_at DESC LIMIT 500').all() as Record<string, string | number | null>[];
  return rows.map((r) => ({
    id: String(r.id),
    check: String(r.check_name),
    severity: r.severity as DiscrepancyItem['severity'],
    asset: (r.asset as string | null) ?? null,
    expected: String(r.expected),
    actual: String(r.actual),
    detectedAt: String(r.detected_at),
    resolved: Number(r.resolved) === 1,
  }));
}

export function diagnostics(db: Db, limit = 50): Diagnostic[] {
  return (db.prepare(`SELECT job, finished_at, started_at, error FROM job_runs WHERE status = 'error' ORDER BY id DESC LIMIT ?`).all(limit) as Record<string, string | null>[]).map((r) => ({
    at: r.finished_at ?? r.started_at ?? '',
    job: String(r.job),
    message: redactText(String(r.error ?? 'unknown error')),
  }));
}

// ---------------------------------------------------------------- roles (VIEW ONLY)

const ROLE_NAMES = ['DEFAULT_ADMIN_ROLE', 'ASSET_MANAGER_ROLE', 'KEEPER_ROLE', 'MARKET_MANAGER_ROLE', 'ROOT_PUBLISHER_ROLE', 'ROOT_GUARDIAN_ROLE', 'POLICY_ADMIN_ROLE', 'PRODUCT_MANAGER_ROLE', 'PAUSER_ROLE', 'TEAM_OPERATOR_ROLE'];
const ROLE_BY_HASH = new Map(ROLE_NAMES.map((n) => [n === 'DEFAULT_ADMIN_ROLE' ? ('0x' + '00'.repeat(32)) : keccak256(toHex(n)), n]));

/** Current role holders reconstructed from indexed RoleGranted/RoleRevoked events. No actions exist. */
export function roleAssignments(db: Db): RoleAssignment[] {
  const evs = queryEvents<{ role: string; account: string }>(db, { names: ['RoleGranted', 'RoleRevoked'] });
  const current = new Map<string, RoleAssignment>();
  for (const e of evs) {
    const k = `${e.chainId}|${e.address}|${e.args.role}|${e.args.account}`;
    if (e.name === 'RoleGranted')
      current.set(k, { chainId: e.chainId, contract: e.address, contractName: e.contract, role: e.args.role, roleName: ROLE_BY_HASH.get(e.args.role as `0x${string}`) ?? null, account: e.args.account, grantedAtBlock: e.blockNumber.toString(), txHash: e.txHash });
    else current.delete(k);
  }
  return [...current.values()].sort((a, b) => (a.contractName + a.roleName < b.contractName + b.roleName ? -1 : 1));
}

// ---------------------------------------------------------------- alert rules

export const AlertRules = z.object({
  version: z.literal(1),
  rules: z.array(
    z.object({
      id: z.string(),
      severity: z.enum(['warning', 'critical']),
      kind: z.enum(['rpc_health', 'rpc_latency_ms', 'rpc_finalized_lag_seconds', 'indexer_lag_blocks', 'indexer_age_seconds', 'indexer_reorgs', 'job_failures_24h', 'settlement_last_status', 'discrepancy_open']),
      gt: z.number().optional(),
      equals: z.string().optional(),
      severityIs: z.enum(['warning', 'critical']).optional(),
      message: z.string(),
    }),
  ),
});
export type AlertRules = z.output<typeof AlertRules>;

export function loadAlertRules(path: string): AlertRules {
  return AlertRules.parse(JSON.parse(readFileSync(path, 'utf8')));
}

const fill = (tpl: string, v: Record<string, unknown>) => tpl.replace(/\{(\w+)\}/g, (_m, k: string) => String(v[k] ?? ''));

export function evaluateRules(rules: AlertRules, s: Pick<OpsStatus, 'rpc' | 'indexer' | 'jobs' | 'discrepancies'>, now = Date.now()): OpsStatus['alerts'] {
  const out: OpsStatus['alerts'] = [];
  const hit = (r: AlertRules['rules'][number], vars: Record<string, unknown>) => out.push({ rule: r.id, severity: r.severity, message: fill(r.message, vars) });
  for (const r of rules.rules) {
    switch (r.kind) {
      case 'rpc_health':
        for (const p of s.rpc) if (p.health === r.equals) hit(r, { ...p });
        break;
      case 'rpc_latency_ms':
        for (const p of s.rpc) if (p.latencyMs !== null && r.gt !== undefined && p.latencyMs > r.gt) hit(r, { ...p, value: p.latencyMs });
        break;
      case 'rpc_finalized_lag_seconds':
        for (const p of s.rpc) if (p.finalizedLagSeconds !== null && r.gt !== undefined && p.finalizedLagSeconds > r.gt) hit(r, { ...p, value: p.finalizedLagSeconds });
        break;
      case 'indexer_lag_blocks':
        for (const p of s.indexer) if (p.lagBlocks !== null && r.gt !== undefined && Number(p.lagBlocks) > r.gt) hit(r, { ...p, value: p.lagBlocks });
        break;
      case 'indexer_age_seconds':
        for (const p of s.indexer) {
          const age = p.lastRunAt ? Math.round((now - Date.parse(p.lastRunAt)) / 1000) : null;
          if (age !== null && r.gt !== undefined && age > r.gt) hit(r, { ...p, value: age });
        }
        break;
      case 'indexer_reorgs': {
        const byChain = new Map(s.indexer.map((p) => [p.chainId, p.reorgs]));
        for (const [chainId, n] of byChain) if (r.gt !== undefined && n > r.gt) hit(r, { chainId, value: n });
        break;
      }
      case 'job_failures_24h':
        for (const j of s.jobs) if (r.gt !== undefined && j.failuresLast24h > r.gt) hit(r, { ...j, value: j.failuresLast24h });
        break;
      case 'settlement_last_status':
        for (const j of s.jobs) if (j.job.startsWith('settlement:') && j.lastStatus === r.equals) hit(r, { ...j });
        break;
      case 'discrepancy_open':
        for (const d of s.discrepancies) if (!d.resolved && d.severity === r.severityIs) hit(r, { ...d, asset: d.asset ?? 'all assets' });
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------- status

export interface MonitorConfig {
  rpcTargets: { chainId: number; provider: string; rpc: IndexerRpc }[];
  rules: AlertRules;
  version: { service: string; codeHash: string };
  environment: OpsStatus['deployment']['environment'];
}

// down > degraded > unknown > ok. An unknown component is never reported as green (red-team MON-01).
function worst(hs: Health[]): Health {
  return hs.includes('down') ? 'down' : hs.includes('degraded') ? 'degraded' : hs.length === 0 || hs.includes('unknown') ? 'unknown' : 'ok';
}

export async function buildOpsStatus(db: Db, cfg: MonitorConfig, now = Date.now()): Promise<OpsStatus> {
  const rpc = await Promise.all(cfg.rpcTargets.map((t) => probeRpc(t.chainId, t.provider, t.rpc)));
  const indexer = indexerProbes(db, now);
  const jobs = jobProbes(db, now);
  const discrepancies = discrepancyItems(db);
  const alerts = evaluateRules(cfg.rules, { rpc, indexer, jobs, discrepancies }, now);
  const econ = sourceStatus(db).filter((s) => s.kind === 'economics');
  const hasLocalEconomics = econ.some((s) => s.chainId === 31337);
  // Indexed public-chain sources, or a published deployments file (the core is live on 4663 since 2026-12-15).
  const hasLiveEconomics = econ.some((s) => s.chainId !== 31337) || (cfg.environment !== 'local' && Object.keys(OMEGA_DEPLOYMENTS).length > 0);
  const overall = alerts.some((a) => a.severity === 'critical') ? 'down' : worst([...rpc.map((r) => r.health), ...indexer.map((i) => i.health), ...jobs.map((j) => j.health), alerts.length ? 'degraded' : 'ok']);
  return {
    generatedAt: new Date(now).toISOString(),
    version: { ...cfg.version, node: process.version },
    deployment: { environment: cfg.environment, omegaContracts: hasLiveEconomics ? 'deployed' : hasLocalEconomics && cfg.environment === 'local' ? 'local anvil' : 'not deployed' },
    overall,
    rpc,
    indexer,
    jobs,
    discrepancies,
    failedSettlementJobs: jobs.filter((j) => j.job.startsWith('settlement:') && (j.lastStatus === 'error' || j.failuresLast24h > 0)),
    alerts,
  };
}

// ---------------------------------------------------------------- incidents + status page

export const IncidentSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  title: z.string().min(3).max(140),
  status: z.enum(['investigating', 'identified', 'monitoring', 'resolved']),
  impact: z.enum(['none', 'minor', 'major', 'critical']),
  components: z.array(z.string().max(40)).max(20),
  startedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
  updates: z.array(z.object({ at: z.string().datetime(), status: z.enum(['investigating', 'identified', 'monitoring', 'resolved']), message: z.string().min(1).max(2000) })).max(200),
  public: z.boolean(),
});
export const IncidentFile = z.object({ items: z.array(IncidentSchema).max(1000) });

/** Incident text is public: reject anything that looks like an address, key, or long hex. */
export function incidentTextProblems(items: Incident[]): string[] {
  const p: string[] = [];
  for (const i of items)
    for (const t of [i.title, ...i.updates.map((u) => u.message)])
      if (/0x[0-9a-fA-F]{40}/.test(t) || /0x[0-9a-fA-F]{64,}/.test(t) || /\b[0-9a-fA-F]{64,}\b/.test(t)) p.push(`incident ${i.id}: remove addresses/hashes/keys from public text`);
  return p;
}

export function readIncidents(path: string): Incident[] {
  try {
    return IncidentFile.parse(JSON.parse(readFileSync(path, 'utf8'))).items as Incident[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

export function writeIncidents(path: string, items: Incident[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ items }, null, 2) + '\n');
  renameSync(tmp, path);
}

export function buildStatusPage(status: OpsStatus, incidents: Incident[]): StatusPage {
  const comp = (id: string, name: string, health: Health, note: string) => ({ id, name, health, note });
  const rpcHealth = worst(status.rpc.map((r) => r.health));
  const idxHealth = worst(status.indexer.map((i) => i.health));
  const recHealth: Health = status.discrepancies.some((d) => !d.resolved && d.severity === 'critical') ? 'down' : status.discrepancies.some((d) => !d.resolved) ? 'degraded' : 'ok';
  const pub = incidents.filter((i) => i.public).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  const active = pub.filter((i) => i.status !== 'resolved');
  return {
    generatedAt: status.generatedAt,
    overall: active.some((i) => i.impact === 'critical' || i.impact === 'major') ? 'down' : active.length ? 'degraded' : worst([rpcHealth, idxHealth]),
    components: [
      comp('rpc', 'Chain RPC (read-only)', rpcHealth, 'Third-party public RPC; Omega does not operate it.'),
      comp('indexer', 'Indexer', idxHealth, 'Indexes finalized blocks only.'),
      comp('reconciliation', 'Reconciliation', recHealth, 'Contract liabilities vs indexed records.'),
      comp('contracts', 'Omega contracts', 'unknown', status.deployment.omegaContracts === 'deployed' ? 'Core contracts deployed on Robinhood Chain (4663); addresses in the published deployments file.' : status.deployment.omegaContracts === 'local anvil' ? 'Local test contracts only.' : 'Not deployed on any public chain.'),
    ],
    incidents: pub.slice(0, 50),
    notice: status.deployment.environment === 'production' ? 'Read-only services that watch Omega’s contracts on Robinhood Chain.' : 'No production Omega services are running here. This page reflects a local test environment.',
  };
}
