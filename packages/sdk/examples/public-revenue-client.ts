/**
 * Public revenue client: (a) the typed client against the API base URL you pass (https://api.omegavault.tech), with a
 * typed error when none is given, and (b) the local 40/50/10 split preview that mirrors RevenueRouter.splitOf.
 *   node packages/sdk/examples/public-revenue-client.ts [apiBaseUrl]
 */
import { ApiError, createOmegaSdk } from '@omega/sdk';
import { formatUnits } from '@omega/domain';

const sdk = createOmegaSdk({ chainId: 4663, api: process.argv[2] ? { baseUrl: process.argv[2] } : {} });
try {
  const s = await sdk.revenue.api.revenueSummary({ chainId: 4663 });
  for (const a of s.byAsset) console.log(a.asset.symbol, 'realized', a.realized, 'pending', a.pending, 'provenance blocks', s.provenance.fromBlock, '-', s.provenance.toBlock);
} catch (e) {
  if (e instanceof ApiError) console.log(`API unavailable: [${e.code}] ${e.message}`);
  else throw e;
}
const example = 5_000_000_000_000_001n; // illustrative amount only, not a real receipt
const split = sdk.revenue.previewSplit(example);
console.log(`Split preview of ${formatUnits(example, 18)} ETH (illustration): HoodLock ${formatUnits(split.hoodlock, 18)}, lockers ${formatUnits(split.lockers, 18)}, team ${formatUnits(split.team, 18)}, dust carried ${split.dust} wei`);
