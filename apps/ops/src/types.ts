/**
 * Re-export of the ops status contract. Source of truth: services/monitoring/src/types.ts
 * (owned by the services track). Type-only import, so nothing from the service is bundled.
 */
export type {
  Health,
  RpcProbe,
  IndexerProbe,
  JobProbe,
  DiscrepancyItem,
  OpsStatus,
  RoleAssignment,
  Diagnostic,
  IncidentStatus,
  Incident,
  StatusPage,
} from '../../../services/monitoring/src/types.ts';

/** Minimal shapes read from the public API (services/api). Unknown extra fields are shown raw. */
export interface ApiHealth {
  status?: string;
  [k: string]: unknown;
}
export type ApiStatus = Record<string, unknown>;
