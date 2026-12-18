/**
 * Poseidon over the BN254 scalar field, compatible with circomlib `Poseidon(n)` (and circomlibjs `buildPoseidon`)
 * for n = 1, 2, 3 inputs: width t = n + 1, 8 full rounds, 56 / 57 / 56 partial rounds, x^5 S-box, constants and MDS
 * from the Grain LFSR exactly as the reference generator (and circomlib) derive them. Used for privacy-pool notes:
 *   precommitment = Poseidon(nullifier, secret), commitment = Poseidon(value, label, precommitment),
 *   nullifierHash = Poseidon(nullifier)   (contracts/circuits/src/withdraw.circom)
 * Vectors: poseidon.test.ts (values computed with circomlibjs 0.1.7, the library the circuit tooling uses).
 * Constants are generated on first use per width and cached (a few ms each).
 */
import { grainGenConstants, poseidon as poseidonPermutation } from '@noble/curves/abstract/poseidon.js';
import { Field } from '@noble/curves/abstract/modular.js';

export const BN254_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

const Fp = Field(BN254_SCALAR_FIELD);
const PARTIAL_ROUNDS: Record<number, number> = { 2: 56, 3: 57, 4: 56 };
const cache = new Map<number, (v: bigint[]) => bigint[]>();

function permutation(t: number) {
  let p = cache.get(t);
  if (!p) {
    const roundsPartial = PARTIAL_ROUNDS[t];
    if (!roundsPartial) throw new RangeError(`Poseidon width ${t} is not supported (1 to 3 inputs)`);
    const c = grainGenConstants({ Fp, t, roundsFull: 8, roundsPartial });
    p = poseidonPermutation({ Fp, t, roundsFull: 8, roundsPartial, sboxPower: 5, ...c });
    cache.set(t, p);
  }
  return p;
}

/** circomlib Poseidon(inputs.length). Every input must be a field element (0 ≤ x < r). */
export function poseidon(inputs: readonly bigint[]): bigint {
  if (inputs.length < 1 || inputs.length > 3) throw new RangeError('Poseidon takes 1 to 3 inputs here');
  for (const x of inputs) if (typeof x !== 'bigint' || x < 0n || x >= BN254_SCALAR_FIELD) throw new RangeError('Poseidon input is not a BN254 field element');
  return permutation(inputs.length + 1)([0n, ...inputs])[0]!;
}

export const poseidon1 = (a: bigint) => poseidon([a]);
export const poseidon2 = (a: bigint, b: bigint) => poseidon([a, b]);
export const poseidon3 = (a: bigint, b: bigint, c: bigint) => poseidon([a, b, c]);
