/** Missions progress (local, factual, optional). Completion is recorded only with the verification the step requires. */
import { z } from 'zod';
import { completeStep, dismissMission, MISSIONS, startMission, type MissionProgress, type MissionStep, type StepVerification } from '@omega/domain';
import { explorerAddressUrl } from '@omega/chain';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';

const Schema = z.record(z.string(), z.object({ missionId: z.string(), steps: z.array(z.object({ stepId: z.string(), completedAt: z.number(), verification: z.enum(['local_state', 'onchain_read', 'user_attested']) })), dismissed: z.boolean() }));

export const missionsStore = createStore<Record<string, MissionProgress>>(load('missions', Schema, {}));
missionsStore.subscribe(() => save('missions', missionsStore.get()));

export function progressOf(id: string): MissionProgress {
  return missionsStore.get()[id] ?? startMission(id);
}

export function markStep(missionId: string, stepId: string, verification: StepVerification, now = Date.now()): void {
  const p = completeStep(progressOf(missionId), stepId, verification, now);
  missionsStore.set((all) => ({ ...all, [missionId]: p }));
}

export function dismiss(missionId: string): void {
  missionsStore.set((all) => ({ ...all, [missionId]: dismissMission(progressOf(missionId)) }));
}

/** Where each mission's main screen is. */
const MISSION_ROUTE: Record<string, string> = { 'review-approvals': '/security', 'secure-device-key': '/vaults', 'know-your-balances': '/' };

/**
 * Where opening a step takes you: its guide for reading steps, the explorer for "open your address", else the screen
 * where the step is done. A self-reported step is marked only when it actually opens something.
 */
export function missionStepTarget(missionId: string, step: Pick<MissionStep, 'id' | 'docPath'>, chainId: number, account: string | null | undefined): { kind: 'internal'; to: string } | { kind: 'external'; href: string } | { kind: 'none'; reason: string } {
  if (step.docPath) return { kind: 'internal', to: `/help${step.docPath}` };
  if (step.id === 'explorer-link') {
    if (!account) return { kind: 'none', reason: 'Connect a wallet or look at an address first.' };
    const href = explorerAddressUrl(chainId, account as `0x${string}`);
    return href ? { kind: 'external', href } : { kind: 'none', reason: 'No public explorer for this network.' };
  }
  return { kind: 'internal', to: MISSION_ROUTE[missionId] ?? '/' };
}

export { MISSIONS };
