/**
 * Missions: optional, educational, factual setup steps. No points, tokens, streaks or rewards; completing a
 * mission never moves funds or changes security settings by itself. Each step names how completion is
 * verified so the UI never claims something it did not observe.
 */
import type { MessageKey } from './i18n.ts';

export type StepVerification =
  /** Observed in local app state (e.g. backup verified via the crypto package). */
  | 'local_state'
  /** Observed via a read-only chain call (e.g. allowance count). */
  | 'onchain_read'
  /** User says they did it; displayed as "marked done by you". */
  | 'user_attested';

export interface MissionStep {
  id: string;
  titleKey: MessageKey;
  verification: StepVerification;
  /** Optional link into product docs. */
  docPath?: string;
}

export interface Mission {
  id: string;
  titleKey: MessageKey;
  summaryKey: MessageKey;
  steps: readonly MissionStep[];
}

export const MISSIONS: readonly Mission[] = [
  {
    id: 'review-approvals',
    titleKey: 'mission.reviewApprovals.title',
    summaryKey: 'mission.reviewApprovals.summary',
    steps: [
      { id: 'connect', titleKey: 'mission.step.connectWallet', verification: 'local_state' },
      { id: 'scan', titleKey: 'mission.step.scanAllowances', verification: 'onchain_read' },
      { id: 'understand-unlimited', titleKey: 'mission.step.understandUnlimited', verification: 'user_attested', docPath: '/user/wallet-security-screening' },
    ],
  },
  {
    id: 'secure-device-key',
    titleKey: 'mission.deviceKey.title',
    summaryKey: 'mission.deviceKey.summary',
    steps: [
      { id: 'create-key', titleKey: 'mission.step.createDeviceKey', verification: 'local_state' },
      { id: 'backup', titleKey: 'mission.step.createBackup', verification: 'local_state' },
      { id: 'verify-backup', titleKey: 'mission.step.verifyBackup', verification: 'local_state' },
    ],
  },
  {
    id: 'know-your-balances',
    titleKey: 'mission.balances.title',
    summaryKey: 'mission.balances.summary',
    steps: [
      { id: 'wallet-vs-vault', titleKey: 'mission.step.walletVsVault', verification: 'user_attested', docPath: '/user/vaults-vs-wallet-balances' },
      { id: 'explorer-link', titleKey: 'mission.step.openExplorer', verification: 'user_attested' },
    ],
  },
];

export interface StepRecord {
  stepId: string;
  completedAt: number;
  verification: StepVerification;
}

export interface MissionProgress {
  missionId: string;
  steps: readonly StepRecord[];
  dismissed: boolean;
}

export function startMission(missionId: string): MissionProgress {
  if (!MISSIONS.some((m) => m.id === missionId)) throw new Error(`unknown mission ${missionId}`);
  return { missionId, steps: [], dismissed: false };
}

export function completeStep(p: MissionProgress, stepId: string, verification: StepVerification, now: number): MissionProgress {
  const mission = MISSIONS.find((m) => m.id === p.missionId);
  const step = mission?.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`unknown step ${stepId}`);
  if (step.verification !== verification) {
    throw new Error(`step ${stepId} must be verified by ${step.verification}, got ${verification}`);
  }
  if (p.steps.some((s) => s.stepId === stepId)) return p;
  return { ...p, steps: [...p.steps, { stepId, completedAt: now, verification }] };
}

export function missionStatus(p: MissionProgress): { done: number; total: number; complete: boolean } {
  const mission = MISSIONS.find((m) => m.id === p.missionId);
  const total = mission?.steps.length ?? 0;
  const done = p.steps.length;
  return { done, total, complete: total > 0 && done === total };
}

export function dismissMission(p: MissionProgress): MissionProgress {
  return { ...p, dismissed: true };
}
