/** Settlement configuration (zod). The reward policy (docs/reward-policy.md) was approved on 2026-12-19, so live settlement is open by default;
 *  SETTLEMENT_LIVE_GATED=true pauses it. The $OMEGA token defaults to the official address in @omega/domain. */
import { z } from 'zod';
import type { Hex } from 'viem';
import { HOODLOCK_DEPLOYMENTS, omegaDeployment } from '@omega/chain';
import { omegaToken } from '@omega/domain';
import { DEFAULT_EPOCH_LENGTH, DEFAULT_EPOCH_ORIGIN, validateEpochConfig } from './eligibility.ts';
import type { SettlementConfig } from './epochs.ts';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as Hex);

export const SettlementEnv = z.object({
  OMEGA_DB_PATH: z.string().default('./data/omega.sqlite'),
  SETTLEMENT_CHAIN_ID: z.coerce.number().int().default(4663),
  SETTLEMENT_OMEGA_TOKEN: addr.optional(),
  SETTLEMENT_LOCKER_ADDRESS: addr.optional(),
  SETTLEMENT_DISTRIBUTOR: addr.optional(),
  SETTLEMENT_EPOCH_ORIGIN: z.coerce.bigint().default(DEFAULT_EPOCH_ORIGIN),
  SETTLEMENT_EPOCH_LENGTH: z.coerce.bigint().default(DEFAULT_EPOCH_LENGTH),
  SETTLEMENT_FIRST_EPOCH: z.coerce.bigint().default(0n),
  SETTLEMENT_OUT_DIR: z.string().default('./data/snapshots'),
  SETTLEMENT_RPC_URL: z.string().url().optional(),
  SETTLEMENT_ECONOMICS_CONFIG: z.string().optional(),
  SETTLEMENT_LIVE_GATED: z.enum(['true', 'false']).default('false'),
  /** Optional public API base (…/v1): the cron job compares its independently computed roots with /v1/epochs. */
  SETTLEMENT_API_URL: z.string().url().optional(),
});
export type SettlementEnv = z.output<typeof SettlementEnv>;

export function loadSettlementEnv(env: NodeJS.ProcessEnv = process.env): SettlementEnv {
  return SettlementEnv.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== '')));
}

export class GatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatedError';
  }
}

/** Build a SettlementConfig; refuses live chains while gated or while the $OMEGA token is unknown. */
export function settlementConfigFromEnv(e: SettlementEnv): SettlementConfig {
  validateEpochConfig(e.SETTLEMENT_EPOCH_ORIGIN, e.SETTLEMENT_EPOCH_LENGTH);
  const live = e.SETTLEMENT_CHAIN_ID === 4663 || e.SETTLEMENT_CHAIN_ID === 46630;
  if (live && e.SETTLEMENT_LIVE_GATED === 'true') throw new GatedError('live settlement is gated until docs/reward-policy.md is approved and the $OMEGA token is set');
  const omega = e.SETTLEMENT_OMEGA_TOKEN ?? (omegaToken(e.SETTLEMENT_CHAIN_ID)?.address as Hex | undefined);
  if (!omega) throw new GatedError(`no $OMEGA token for chain ${e.SETTLEMENT_CHAIN_ID}: set SETTLEMENT_OMEGA_TOKEN`);
  // Default: the RewardDistributor of the published deployments file (@omega/chain OMEGA_DEPLOYMENTS).
  const distributor = e.SETTLEMENT_DISTRIBUTOR ?? (omegaDeployment(e.SETTLEMENT_CHAIN_ID, 'rewardDistributor')?.toLowerCase() as Hex | undefined);
  if (!distributor) throw new GatedError('SETTLEMENT_DISTRIBUTOR unset and no RewardDistributor in the deployments file for this chain');
  const locker = e.SETTLEMENT_LOCKER_ADDRESS ?? (HOODLOCK_DEPLOYMENTS[e.SETTLEMENT_CHAIN_ID]?.address as Hex | undefined);
  if (!locker) throw new Error(`no HoodLock locker for chain ${e.SETTLEMENT_CHAIN_ID}`);
  return {
    chainId: e.SETTLEMENT_CHAIN_ID,
    locker,
    distributor,
    omegaToken: omega,
    epochOrigin: e.SETTLEMENT_EPOCH_ORIGIN,
    epochLength: e.SETTLEMENT_EPOCH_LENGTH,
  };
}
