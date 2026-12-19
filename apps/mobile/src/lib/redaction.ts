/**
 * Display redaction and support diagnostics. Activity is redacted by default: amounts are hidden and addresses are
 * masked until the user chooses "Show details" on their own screen. Diagnostics are built from an allowlist of
 * non-sensitive fields, run through @omega/crypto `redact`, scanned again, and shown in full to the user before
 * anything is shared. Nothing is sent automatically.
 */
import { redact, redactString, maskAddress } from '@omega/crypto';
import type { Job } from '@omega/domain';

export const HIDDEN_AMOUNT = '••••';

export interface JobView {
  id: string;
  kind: string;
  state: string;
  chainId: number;
  amount: string;
  counterparty: string;
  txHash?: string;
  updatedAt: number;
}

export function viewJob(job: Job, opts: { reveal: boolean; formatAmount: (raw: bigint, assetId: string) => string }): JobView {
  const counterparty = job.material.recipient ?? job.material.to;
  return {
    id: job.id,
    kind: job.kind,
    state: job.state,
    chainId: job.material.chainId,
    amount: opts.reveal ? opts.formatAmount(BigInt(job.material.amountRaw), job.material.assetId) : HIDDEN_AMOUNT,
    counterparty: opts.reveal ? counterparty : maskAddress(counterparty),
    ...(job.txHash ? { txHash: opts.reveal ? job.txHash : `${job.txHash.slice(0, 10)}…` } : {}),
    updatedAt: job.updatedAt,
  };
}

/** Redacted notification text: never an amount or address by default. */
export function notificationText(job: Pick<Job, 'kind' | 'state'>, opts: { includeDetails?: boolean; amount?: string } = {}): { title: string; body: string } {
  const what = job.kind.replace(/_/g, ' ');
  const title = job.state === 'finalized' ? 'Finalized on chain' : job.state === 'failed' ? 'Operation failed' : 'Operation update';
  const body = opts.includeDetails && opts.amount ? `${what}: ${opts.amount}, ${job.state}` : `A ${what} is now ${job.state}. Open Omega Wallet to see details.`;
  return { title, body };
}

export interface DiagnosticsInput {
  appVersion: string;
  buildNumber: string;
  platform: string;
  osVersion: string;
  runtime: string;
  mode: string;
  watchedAddress?: string | null;
  vault: { hasDeviceKey: boolean; deviceKeyHash?: string | null; recoveryKitCreated: boolean; backupVerified: boolean; enrolledDevices: number };
  prefs: Record<string, unknown>;
  jobs: Job[];
  lastErrors: string[];
  secureStorage: string;
  biometrics: string;
}

/** Allowlisted, redacted diagnostics object. Addresses masked; key hashes truncated to a fingerprint. */
export function buildDiagnostics(d: DiagnosticsInput, now: number): Record<string, unknown> {
  const fp = (h?: string | null) => (h ? `${h.slice(0, 10)}…${h.slice(-8)}` : null);
  const stateCounts: Record<string, number> = {};
  for (const j of d.jobs) stateCounts[`${j.kind}:${j.state}`] = (stateCounts[`${j.kind}:${j.state}`] ?? 0) + 1;
  const obj = {
    generatedAt: new Date(now).toISOString(),
    app: { version: d.appVersion, build: d.buildNumber, runtime: d.runtime },
    device: { platform: d.platform, os: d.osVersion, secureStorage: d.secureStorage, biometrics: d.biometrics },
    mode: d.mode,
    watched: d.watchedAddress ? maskAddress(d.watchedAddress) : null,
    vault: { ...d.vault, deviceKeyHash: fp(d.vault.deviceKeyHash) },
    prefs: d.prefs,
    activity: { total: d.jobs.length, byState: stateCounts },
    recentErrors: d.lastErrors.slice(-10).map((e) => redactString(e).slice(0, 300)),
  };
  return redact(obj) as Record<string, unknown>;
}

/** Final gate before showing/sharing: returns a list of problems; the UI refuses to share if non-empty. */
export function scanForSecrets(text: string): string[] {
  const issues: string[] = [];
  if (/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/.test(text)) issues.push('32-byte hex value');
  if (/[0-9a-fA-F]{128,}/.test(text)) issues.push('long hex blob');
  if (/\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/.test(text)) issues.push('word sequence that looks like a recovery phrase');
  if (/0x[0-9a-fA-F]{40}(?![0-9a-fA-F…])/.test(text)) issues.push('unmasked address');
  if (/omega-pair(resp)?:v1[?/](?!\[REDACTED)/.test(text)) issues.push('pairing session data');
  if (/[A-Za-z0-9+/_-]{200,}/.test(text)) issues.push('long encoded blob');
  return issues;
}

export function diagnosticsText(obj: Record<string, unknown>): string {
  return JSON.stringify(obj, null, 2);
}
