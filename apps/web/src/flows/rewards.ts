/**
 * Rewards: HoodLock locks for an address, read live from the RobinhoodLocker contract (read-only), plus an
 * eligibility explanation. $OMEGA launches on Pons (address in packages/domain/src/omegaToken.ts; null until then) and
 * rewards follow the reward policy once its contract is deployed; until then the page says so instead of estimating.
 */
import { createHoodLockAdapter, readErc20Metadata, type HoodLock, type ReadClient } from '@omega/chain';
import type { Fresh } from '../data/queryCache.ts';
import { economicsState, omegaToken } from '@omega/domain';
import { TOKENS_4663 } from './tokens.ts';

export interface LockRow extends HoodLock {
  symbol: string;
  decimals: number | null;
  tokenVerified: boolean;
  unlocked: boolean;
  eligible: false;
  eligibilityReason: string;
}

export interface LocksRead {
  owner: `0x${string}`;
  active: LockRow[];
  withdrawn: LockRow[];
  staleIds: bigint[];
  duplicateIds: bigint[];
  totalLocks: bigint;
  fee: bigint;
  contract: `0x${string}`;
  block: bigint;
}

/** The official $OMEGA, from packages/domain/src/omegaToken.ts (null until the Pons launch). */
export const OMEGA_TOKEN_ADDRESS: `0x${string}` | null = omegaToken(4663)?.address ?? null;

export function eligibilityReason(token: `0x${string}`, omega: `0x${string}` | null = OMEGA_TOKEN_ADDRESS): string {
  if (omega === null) return 'Not yet: weekly rewards are for locked $OMEGA, and $OMEGA has not launched yet (it launches on Pons).';
  if (token.toLowerCase() !== omega) return 'No: only locked $OMEGA (the official address) earns rewards.';
  return economicsState().rewards ? 'Yes, this is the official $OMEGA. It counts for every UTC week it stays locked.' : 'Yes, this is the official $OMEGA. Weekly rewards start once their contract is deployed.';
}

export async function readLocks(rc: ReadClient, owner: `0x${string}`, nowSeconds = BigInt(Math.floor(Date.now() / 1000))): Promise<Fresh<LocksRead>> {
  const hl = createHoodLockAdapter(rc);
  const block = await rc.client.getBlockNumber();
  const [owned, totalLocks, fee] = await Promise.all([hl.getOwnedLocks(owner, { blockNumber: block }), hl.totalLocks(block), hl.fee(block)]);
  const meta = new Map<string, { symbol: string; decimals: number | null; verified: boolean }>();
  for (const l of [...owned.active, ...owned.withdrawn]) {
    if (meta.has(l.token)) continue;
    const reg = TOKENS_4663.find((t) => t.address === l.token);
    if (reg) meta.set(l.token, { symbol: reg.symbol, decimals: reg.decimals, verified: true });
    else {
      const m = await readErc20Metadata(rc, l.token, block).catch(() => null);
      meta.set(l.token, { symbol: m?.symbol ?? 'UNKNOWN', decimals: m?.decimals ?? null, verified: false });
    }
  }
  const row = (l: HoodLock): LockRow => {
    const m = meta.get(l.token)!;
    return { ...l, symbol: m.symbol, decimals: m.decimals, tokenVerified: m.verified, unlocked: l.unlockTime <= nowSeconds, eligible: false, eligibilityReason: eligibilityReason(l.token) };
  };
  return {
    data: { owner: owned.owner, active: owned.active.map(row), withdrawn: owned.withdrawn.map(row), staleIds: owned.staleIds, duplicateIds: owned.duplicateIds, totalLocks, fee, contract: hl.address, block },
    source: rc.provider,
    block,
  };
}

export const ELIGIBILITY_RULES: readonly string[] = [
  'Lock $OMEGA on HoodLock, earn half of Omega’s product fees, paid out every week. Just holding $OMEGA in a wallet does not count.',
  'The plan: each week (UTC), the more you lock and the longer it stays locked, the bigger your share. These rules still need final approval.',
  'If you give a lock to someone else, its rewards go to the new owner.',
  'Rewards are not guaranteed. We don’t guess how much you might earn.',
];
