/** Privacy-pool proofs: PLONK (snarkjs 0.7.6) over the public Hermez Powers of Tau. No setup ceremony. */
/**
 * PLONK proof as the snarkjs PLONK Solidity verifier takes it (uint256[24], plonk.exportSolidityCallData order):
 * A, B, C, Z, T1, T2, T3, Wxi, Wxiw (x, y each), then eval_a, eval_b, eval_c, eval_s1, eval_s2, eval_zw. Decimal strings.
 */
export type PlonkProof = string[];
export const PLONK_PROOF_WORDS = 24;

/** uint256[24] as viem types it. */
export type ProofWords = readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
/** uint256[24] for viem; throws on a wrong length or a non-decimal word. */
export function proofWords(p: PlonkProof): ProofWords {
  if (!Array.isArray(p) || p.length !== PLONK_PROOF_WORDS || !p.every((x) => typeof x === 'string' && /^\d{1,78}$/.test(x))) {
    throw new Error('A proof must be 24 decimal field elements (PLONK).');
  }
  return p.map((x) => BigInt(x)) as unknown as ProofWords;
}

/** The fields of a snarkjs PLONK proof object this module reads (snarkjs plonk.fullProve output). */
export interface SnarkjsPlonkProof {
  A: readonly unknown[]; B: readonly unknown[]; C: readonly unknown[]; Z: readonly unknown[];
  T1: readonly unknown[]; T2: readonly unknown[]; T3: readonly unknown[]; Wxi: readonly unknown[]; Wxiw: readonly unknown[];
  eval_a: unknown; eval_b: unknown; eval_c: unknown; eval_s1: unknown; eval_s2: unknown; eval_zw: unknown;
}

/** Same words, same order as snarkjs plonk.exportSolidityCallData (affine x, y of each point; then the evaluations). */
export function plonkProofFromSnarkjs(p: SnarkjsPlonkProof): PlonkProof {
  const s = (x: unknown) => BigInt(x as string).toString();
  const pts = [p.A, p.B, p.C, p.Z, p.T1, p.T2, p.T3, p.Wxi, p.Wxiw].flatMap((pt) => [s(pt[0]), s(pt[1])]);
  const out = [...pts, ...[p.eval_a, p.eval_b, p.eval_c, p.eval_s1, p.eval_s2, p.eval_zw].map(s)];
  proofWords(out);
  return out;
}
