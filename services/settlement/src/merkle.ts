/**
 * Merkle tree matching contracts/src/economics/RewardDistributor.sol + lib/MerkleProofLib.sol EXACTLY:
 *
 *   leaf  = keccak256(bytes.concat(keccak256(abi.encode(chainid, distributor, epoch, account, asset, amount))))
 *   node  = keccak256(min(a, b) ‖ max(a, b))            (sorted pair, 32-byte big-endian compare)
 *   verify: h = leaf; for p in proof: h = node(h, p); h == root
 *
 * Construction (ours; any construction verifies with sorted pairs as long as proofs match it): leaves are sorted
 * ascending by hash and paired left-to-right; an odd node at the end of a layer is promoted unchanged (no proof
 * element). Duplicate leaves are rejected (an account/asset pair appears at most once per epoch).
 */
import { encodeAbiParameters, keccak256, concat, type Hex } from 'viem';

export interface LeafInput {
  chainId: bigint;
  distributor: Hex;
  epoch: bigint;
  account: Hex;
  asset: Hex;
  amount: bigint;
}

const LEAF_PARAMS = [
  { type: 'uint256' },
  { type: 'address' },
  { type: 'uint256' },
  { type: 'address' },
  { type: 'address' },
  { type: 'uint256' },
] as const;

export function leafHash(l: LeafInput): Hex {
  const inner = keccak256(encodeAbiParameters(LEAF_PARAMS, [l.chainId, l.distributor, l.epoch, l.account, l.asset, l.amount]));
  return keccak256(inner);
}

export function hashPair(a: Hex, b: Hex): Hex {
  const [lo, hi] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return keccak256(concat([lo, hi]));
}

export interface MerkleTree {
  root: Hex;
  leaves: Hex[]; // sorted
  layers: Hex[][];
}

export class MerkleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MerkleError';
  }
}

export const ZERO_ROOT = ('0x' + '00'.repeat(32)) as Hex;

export function buildTree(leafHashes: readonly Hex[]): MerkleTree {
  const leaves = [...leafHashes].map((h) => h.toLowerCase() as Hex).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  for (let i = 1; i < leaves.length; i++) if (leaves[i] === leaves[i - 1]) throw new MerkleError('duplicate leaf');
  if (leaves.length === 0) return { root: ZERO_ROOT, leaves, layers: [] };
  const layers: Hex[][] = [leaves];
  while (layers[layers.length - 1]!.length > 1) {
    const cur = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? hashPair(cur[i]!, cur[i + 1]!) : cur[i]!);
    layers.push(next);
  }
  return { root: layers[layers.length - 1]![0]!, leaves, layers };
}

export function getProof(tree: MerkleTree, leaf: Hex): Hex[] {
  let idx = tree.leaves.indexOf(leaf.toLowerCase() as Hex);
  if (idx < 0) throw new MerkleError('leaf not in tree');
  const proof: Hex[] = [];
  for (let l = 0; l < tree.layers.length - 1; l++) {
    const layer = tree.layers[l]!;
    const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (sib < layer.length) proof.push(layer[sib]!);
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export function verifyProof(proof: readonly Hex[], root: Hex, leaf: Hex): boolean {
  let h = leaf.toLowerCase() as Hex;
  for (const p of proof) h = hashPair(h, p);
  return h === root.toLowerCase();
}
