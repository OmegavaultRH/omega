/**
 * Support diagnostics (brief §08): a privacy-sensitive export the user previews before saving. Everything goes
 * through @omega/crypto redact(): secrets dropped by key name, long blobs removed, addresses masked.
 * Never included: key containers, passphrases, recovery kits, notes, signatures, full addresses (unless the user
 * opts in), localStorage dumps.
 */
import { redact } from '@omega/crypto';
import type { StoredJob } from '../jobs/jobStore.ts';
import type { Settings } from '../state/settings.ts';
import type { WalletState } from '../wallet/walletController.ts';
import { SUPPORT_MATRIX_VERSION } from '@omega/chain';

export interface DiagnosticsInput {
  appVersion: string;
  now: number;
  settings: Settings;
  wallet: WalletState;
  jobs: readonly StoredJob[];
  freshness: { key: string; status: string; source?: string; block?: string; ageMs?: number; error?: string }[];
  deviceKeyCount: number;
  vaultCount: number;
  userAgent: string;
  includeFullAddresses?: boolean;
}

export function buildDiagnostics(i: DiagnosticsInput): unknown {
  const raw = {
    generatedAt: new Date(i.now).toISOString(),
    app: { name: '@omega/web', version: i.appVersion, supportMatrix: SUPPORT_MATRIX_VERSION },
    environment: i.settings.environment,
    preferences: { theme: i.settings.theme, motion: i.settings.motion, sound: i.settings.sound, coreView: i.settings.coreView, demoDataset: i.settings.demoDataset },
    endpoints: { localRpcUrl: i.settings.localRpcUrl, apiBaseUrl: i.settings.apiBaseUrl },
    browser: i.userAgent.slice(0, 160),
    wallet: { status: i.wallet.status, walletName: i.wallet.wallets.find((w) => w.uuid === i.wallet.selected)?.name ?? null, chainId: i.wallet.chainId, account: i.wallet.account, discovered: i.wallet.wallets.length, conflicts: i.wallet.conflicts.length, lastInvalidation: i.wallet.lastInvalidation },
    watchedAccount: i.settings.watched,
    localKeys: { deviceKeys: i.deviceKeyCount, vaults: i.vaultCount, remark: 'Key containers are never included.' },
    jobs: i.jobs.slice(0, 50).map(({ job, meta }) => ({ id: job.id, kind: job.kind, state: job.state, chainId: job.material.chainId, from: job.material.from, to: job.material.to, txHash: job.txHash ?? null, error: job.error?.code ?? null, updatedAt: new Date(job.updatedAt).toISOString(), interrupted: meta.interrupted ?? false })),
    freshness: i.freshness,
  };
  return redact(raw, { maskAddresses: !i.includeFullAddresses });
}

export function diagnosticsText(d: unknown): string {
  return JSON.stringify(d, null, 2);
}
