/**
 * HoodLock integration (read-only, Robinhood Chain mainnet).
 *   node packages/sdk/examples/hoodlock-integration.ts [ownerAddress]
 * Reads totals, the newest lock, and the locks currently owned by an address (stale-ownership filtered).
 */
import { createOmegaSdk } from '@omega/sdk';
import { formatUnits } from '@omega/domain';

const sdk = createOmegaSdk({ chainId: 4663 });
try {
  const [total, fee] = await Promise.all([sdk.hoodlock.totalLocks(), sdk.hoodlock.fee()]);
  console.log(`HoodLock: ${total} locks, flat fee ${formatUnits(fee, 18)} ETH`);
  const newest = await sdk.hoodlock.getLock(total - 1n);
  console.log('newest lock', { id: newest.id, owner: newest.owner, token: newest.token, amount: newest.amount, unlockTime: new Date(Number(newest.unlockTime) * 1000).toISOString(), withdrawn: newest.withdrawn });
  const owner = (process.argv[2] ?? newest.owner) as `0x${string}`;
  const owned = await sdk.hoodlock.locksOf(owner);
  console.log(`owner ${owner} at block ${owned.blockNumber}: ${owned.active.length} active, ${owned.withdrawn.length} withdrawn, ${owned.staleIds.length} transferred away (ignored)`);
  console.log(sdk.hoodlock.lockFlowNotice);
} catch (e) {
  console.error('read failed (network/RPC):', (e as Error).message);
  process.exitCode = 1;
}
