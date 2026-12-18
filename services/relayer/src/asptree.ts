/**
 * ASP (association set) Merkle root: Poseidon binary tree of depth 20 over the approved labels, in approval order,
 * empty leaves = 0 and empty subtrees = the zero hashes zeros[i+1] = Poseidon(zeros[i], zeros[i]). Exactly the `Tree` of
 * apps/web/e2e/devnet-privacy.mjs (circomlibjs buildPoseidon) and the withdraw circuit's ASP inclusion proof.
 * Vectors: test-vectors/asp-root.json (computed with circomlibjs and the devnet Tree).
 */
import { poseidon2 } from '@omega/crypto';

export const ASP_DEPTH = 20;
export const ASP_MAX_LEAVES = 1 << ASP_DEPTH;

let zerosMemo: bigint[] | null = null;
export function zeroHashes(): bigint[] {
  if (!zerosMemo) {
    const z = [0n];
    for (let i = 0; i < ASP_DEPTH; i++) z.push(poseidon2(z[i]!, z[i]!));
    zerosMemo = z;
  }
  return zerosMemo;
}

export function aspRoot(labels: readonly bigint[]): bigint {
  if (labels.length > ASP_MAX_LEAVES) throw new RangeError('ASP tree is full');
  const zeros = zeroHashes();
  let cur = labels.slice();
  for (let lvl = 0; lvl < ASP_DEPTH; lvl++) {
    const next: bigint[] = [];
    for (let i = 0; i < Math.ceil(cur.length / 2); i++) next.push(poseidon2(cur[2 * i]!, 2 * i + 1 < cur.length ? cur[2 * i + 1]! : zeros[lvl]!));
    cur = next;
  }
  return cur.length ? cur[0]! : zeros[ASP_DEPTH]!;
}
