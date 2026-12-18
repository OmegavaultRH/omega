import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { claimCall, verifyRewardProof } from './rewardClaims.ts';

const pair = (a: Hex, b: Hex) => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], BigInt(a) < BigInt(b) ? [a, b] : [b, a]));

describe('reward claims', () => {
  it('verifies sorted-pair Merkle proofs like MerkleProofLib, rejects a wrong leaf', () => {
    const l = [keccak256('0x01'), keccak256('0x02'), keccak256('0x03')] as Hex[];
    const n01 = pair(l[0]!, l[1]!);
    const root = pair(n01, l[2]!);
    expect(verifyRewardProof([l[1]!, l[2]!], root, l[0]!)).toBe(true);
    expect(verifyRewardProof([n01], root, l[2]!)).toBe(true);
    expect(verifyRewardProof([l[1]!, l[2]!], root, keccak256('0x04'))).toBe(false);
    expect(verifyRewardProof([], l[0]!, l[0]!)).toBe(true);
  });
  it('builds claim calldata for the account in the leaf', () => {
    const c = claimCall({ epoch: 2971, asset: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', amount: 5n, proof: [], distributor: '0x34205fc63e418e7a1c1e0561a3b048678e07bcbb' }, '0x00000000000000000000000000000000000a11ce');
    expect(c.to).toBe('0x34205fc63e418e7a1c1e0561a3b048678e07bcbb');
    expect(c.data.startsWith('0x')).toBe(true);
    expect(c.data.toLowerCase()).toContain('a11ce');
  });
});
