/**
 * Weekly reward claims: the connected address's leaves from the public API (/v1/epochs/:id/proof/:address), each one
 * checked against the RewardDistributor on chain before it is offered (root active, not claimed yet, leaf hash equal,
 * proof verifies against the on-chain root). The claim itself is built here and signed in the user's wallet; anyone
 * may submit a claim and the funds always go to the account in the leaf.
 */
import { encodeFunctionData, encodeAbiParameters, keccak256, parseAbi, type Hex } from 'viem';
import { omegaDeployment, type ReadClient } from '@omega/chain';
import type { RevenueApiClient } from '@omega/sdk';

export const DISTRIBUTOR_CLAIM_ABI = parseAbi([
  'function claim(uint256 epoch, address account, address asset, uint256 amount, bytes32[] proof)',
  'function hasClaimed(uint256 epoch, address account, address asset) view returns (bool)',
  'function isRootActive(uint256 epoch) view returns (bool)',
  'function getRoot(uint256 epoch) view returns ((bytes32 root, bytes32 snapshotHash, uint256 totalEligibleWeight, uint64 proposedAt, uint64 activatesAt, uint64 unclaimedExpiry, bool proposed))',
  'function leafHash(uint256 epoch, address account, address asset, uint256 amount) view returns (bytes32)',
]);

export interface ClaimableReward {
  epoch: number;
  asset: Hex;
  amount: bigint;
  proof: Hex[];
  distributor: Hex;
}

/** Sorted-pair Merkle verification, the same as MerkleProofLib.verify. */
export function verifyRewardProof(proof: readonly Hex[], root: Hex, leaf: Hex): boolean {
  let h = leaf;
  for (const p of proof) {
    const [a, b] = BigInt(h) < BigInt(p) ? [h, p] : [p, h];
    h = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [a, b]));
  }
  return h.toLowerCase() === root.toLowerCase();
}

export async function readClaimable(rc: ReadClient, api: RevenueApiClient, account: Hex, chainId = 4663): Promise<ClaimableReward[]> {
  const distributor = omegaDeployment(chainId, 'rewardDistributor');
  if (!distributor) return [];
  const epochs = await api.rewardEpochs({ limit: 52 });
  const out: ClaimableReward[] = [];
  for (const e of epochs.items.filter((x) => x.merkleRoot && (x.status === 'published' || x.status === 'settled'))) {
    const p = await api.epochProof(e.epoch, account, { chain: chainId }).catch(() => null);
    if (!p || p.distributor.toLowerCase() !== distributor.toLowerCase() || p.account !== account.toLowerCase()) continue;
    const r = rc.client;
    const [active, onchain] = await Promise.all([
      r.readContract({ address: distributor, abi: DISTRIBUTOR_CLAIM_ABI, functionName: 'isRootActive', args: [BigInt(e.epoch)] }),
      r.readContract({ address: distributor, abi: DISTRIBUTOR_CLAIM_ABI, functionName: 'getRoot', args: [BigInt(e.epoch)] }),
    ]);
    if (!active || onchain.root.toLowerCase() !== p.root.toLowerCase()) continue;
    for (const c of p.claims) {
      const [done, leaf] = await Promise.all([
        r.readContract({ address: distributor, abi: DISTRIBUTOR_CLAIM_ABI, functionName: 'hasClaimed', args: [BigInt(e.epoch), account, c.asset] }),
        r.readContract({ address: distributor, abi: DISTRIBUTOR_CLAIM_ABI, functionName: 'leafHash', args: [BigInt(e.epoch), account, c.asset, c.amount] }),
      ]);
      if (done || leaf.toLowerCase() !== c.leaf.toLowerCase() || !verifyRewardProof(c.proof as Hex[], onchain.root, leaf)) continue;
      out.push({ epoch: e.epoch, asset: c.asset, amount: c.amount, proof: c.proof as Hex[], distributor });
    }
  }
  return out;
}

export function claimCall(c: ClaimableReward, account: Hex): { to: Hex; data: Hex } {
  return { to: c.distributor, data: encodeFunctionData({ abi: DISTRIBUTOR_CLAIM_ABI, functionName: 'claim', args: [BigInt(c.epoch), account, c.asset, c.amount, c.proof] }) };
}
