/**
 * Poseidon Merkle trees of the privacy pools (depth 20, empty leaf 0, left-filled), as in PrivacyPoolBase._insert and
 * the relayer's ASP tree (services/relayer/src/asptree.ts). Used to build the private inputs of a withdrawal proof on
 * this device: the note's path in the pool's state tree and its label's path in the ASP's approved-label tree.
 */
import { poseidon2 } from '@omega/crypto';

export const TREE_DEPTH = 20;

let ZEROS: bigint[] | null = null;
/** zeros[i] = root of an empty subtree of height i. */
export function zeros(): bigint[] {
  if (!ZEROS) {
    const z = [0n];
    for (let i = 0; i < TREE_DEPTH; i++) z.push(poseidon2(z[i]!, z[i]!));
    ZEROS = z;
  }
  return ZEROS;
}

function layers(leaves: readonly bigint[]): bigint[][] {
  const z = zeros();
  const ls: bigint[][] = [leaves.slice()];
  for (let lvl = 0; lvl < TREE_DEPTH; lvl++) {
    const cur = ls[lvl]!;
    const next: bigint[] = [];
    for (let i = 0; i < Math.ceil(cur.length / 2); i++) next.push(poseidon2(cur[2 * i]!, 2 * i + 1 < cur.length ? cur[2 * i + 1]! : z[lvl]!));
    ls.push(next);
  }
  return ls;
}

export function merkleRoot(leaves: readonly bigint[]): bigint {
  if (leaves.length === 0) return zeros()[TREE_DEPTH]!;
  return layers(leaves)[TREE_DEPTH]![0]!;
}

export interface MerklePath {
  root: bigint;
  elements: bigint[];
  indices: number[];
}

export function merklePath(leaves: readonly bigint[], index: number): MerklePath {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new Error(`leaf ${index} is not in the tree (${leaves.length} leaves)`);
  const ls = layers(leaves);
  const z = zeros();
  const elements: bigint[] = [];
  const indices: number[] = [];
  let i = index;
  for (let lvl = 0; lvl < TREE_DEPTH; lvl++) {
    const sib = i ^ 1;
    elements.push(sib < ls[lvl]!.length ? ls[lvl]![sib]! : z[lvl]!);
    indices.push(i & 1);
    i >>= 1;
  }
  return { root: ls[TREE_DEPTH]![0]!, elements, indices };
}

/**
 * Incremental roots, as the pool computes them: roots[k] = root after inserting leaves[0..k]. Used to find which
 * prefix of a label list an on-chain ASP root commits to (one O(depth) update per leaf).
 */
export function prefixRoots(leaves: readonly bigint[]): bigint[] {
  const z = zeros();
  const filled = z.slice(0, TREE_DEPTH);
  const out: bigint[] = [];
  leaves.forEach((leaf, index) => {
    let cur = index;
    let h = leaf;
    for (let i = 0; i < TREE_DEPTH; i++) {
      if ((cur & 1) === 0) {
        filled[i] = h;
        h = poseidon2(h, z[i]!);
      } else h = poseidon2(filled[i]!, h);
      cur >>= 1;
    }
    out.push(h);
  });
  return out;
}
