/**
 * Ops status contract (consumed by apps/ops and alert rules). All block numbers and amounts are decimal
 * strings on the wire. Nothing here contains keys, notes, or user-identifying query data.
 *
 * Monitoring HTTP (binds 127.0.0.1 only, default port 3501):
 *   GET  /ops/status          → OpsStatus
 *   GET  /ops/roles           → { items: RoleAssignment[], source: string }
 *   GET  /ops/diagnostics     → { items: Diagnostic[] }   (redacted)
 *   GET  /ops/incidents       → { items: Incident[] }
 *   PUT  /ops/incidents       → body { items: Incident[] }, header `x-ops-passphrase` (LOCAL DEV GATE ONLY)
 *   GET  /public/status.json  → StatusPage (public incidents + component states)
 */
export type Health = 'ok' | 'degraded' | 'down' | 'unknown';

export interface RpcProbe {
  chainId: number;
  name: string;
  /** Host only, never full URL with credentials. */
  provider: string;
  health: Health;
  latencyMs: number | null;
  latestBlock: string | null;
  finalizedBlock: string | null;
  finalizedLagBlocks: string | null;
  finalizedLagSeconds: number | null;
  error: string | null;
  checkedAt: string;
}

export interface IndexerProbe {
  chainId: number;
  sourceId: string;
  health: Health;
  checkpointBlock: string | null;
  /** Target head (finalized) last seen by the indexer run. */
  headBlock: string | null;
  lagBlocks: string | null;
  lastRunAt: string | null;
  lastRunStatus: 'ok' | 'error' | null;
  events: number;
  reorgs: number;
  /** Cutoff used by the last run (finalized_tag | depth_fallback | latest_minus_confirmations), if recorded. */
  headSource?: string | null;
  /** What an independent witness provider confirmed in the last successful run (G-R1): none | headers | headers_and_logs. */
  witness?: string | null;
}

export interface JobProbe {
  job: string;
  health: Health;
  lastStatus: 'ok' | 'error' | 'running' | null;
  lastRunAt: string | null;
  failuresLast24h: number;
  lastError: string | null;
}

export interface DiscrepancyItem {
  id: string;
  check: string;
  severity: 'info' | 'warning' | 'critical';
  asset: string | null;
  expected: string;
  actual: string;
  detectedAt: string;
  resolved: boolean;
}

export interface OpsStatus {
  generatedAt: string;
  version: { service: string; codeHash: string; node: string };
  deployment: { environment: 'local' | 'testnet' | 'production'; omegaContracts: 'not deployed' | 'local anvil' | 'deployed' };
  overall: Health;
  rpc: RpcProbe[];
  indexer: IndexerProbe[];
  jobs: JobProbe[];
  discrepancies: DiscrepancyItem[];
  failedSettlementJobs: JobProbe[];
  alerts: { rule: string; severity: 'warning' | 'critical'; message: string }[];
}

export interface RoleAssignment {
  chainId: number;
  contract: string;
  contractName: string;
  role: string;
  roleName: string | null;
  account: string;
  grantedAtBlock: string;
  txHash: string;
}

export interface Diagnostic {
  at: string;
  job: string;
  /** Redacted: addresses, keys, URLs with credentials, and long hex are masked. */
  message: string;
}

export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';

export interface Incident {
  id: string;
  title: string;
  status: IncidentStatus;
  impact: 'none' | 'minor' | 'major' | 'critical';
  components: string[];
  startedAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** Public text only. */
  updates: { at: string; status: IncidentStatus; message: string }[];
  public: boolean;
}

export interface StatusPage {
  generatedAt: string;
  overall: Health;
  components: { id: string; name: string; health: Health; note: string }[];
  incidents: Incident[];
  notice: string;
}
