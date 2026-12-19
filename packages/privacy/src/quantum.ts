/**
 * Quantum Privacy Pool notes (contracts/src/privacy/QuantumAuthPrivacyPool.sol). Every note commits a ONE-TIME ML-DSA-65
 * key: precommitment = Poseidon(nullifier, secret, authKeyHash), authKeyHash = keccak256(publicKey) mod r. Every spend
 * (withdrawal and ragequit) also needs an ML-DSA signature from that key over a message bound to the chain, the pool,
 * its scope and the whole statement. Only the 32-byte key seed is kept (inside the encrypted notes file); the key is
 * re-derived when it is needed (FIPS 204 deterministic key generation from the seed).
 *
 * What this protects: spending authorization. The PLONK proof and the note encryption are classical, as stated on
 * the Privacy page.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, toHex, type Address, type Hex } from 'viem';
import { BN254_SCALAR_FIELD as R, mldsaKeygen, mldsaSign, mldsaVerify, OMEGA_VAULT_CONTEXT, poseidon3, randomHex } from '@omega/crypto';
import { proofWords, type PlonkProof } from './proof.ts';

export const WITHDRAW_AUTH_DOMAIN = keccak256(toHex('OMEGA_QPP_WITHDRAW_AUTH_V0'));
export const RAGEQUIT_AUTH_DOMAIN = keccak256(toHex('OMEGA_QPP_RAGEQUIT_AUTH_V0'));

export const QUANTUM_POOL_ABI = [
  {
    type: 'function',
    name: 'withdraw',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'w', type: 'tuple', components: [{ name: 'processor', type: 'address' }, { name: 'recipient', type: 'address' }, { name: 'feeRecipient', type: 'address' }, { name: 'relayFee', type: 'uint256' }, { name: 'data', type: 'bytes' }] },
      { name: 'proof', type: 'uint256[24]' },
      { name: 'pub', type: 'uint256[7]' },
      { name: 'pqPublicKey', type: 'bytes' },
      { name: 'pqSignature', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'ragequit',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'value', type: 'uint256' },
      { name: 'label', type: 'uint256' },
      { name: 'nullifier', type: 'uint256' },
      { name: 'secret', type: 'uint256' },
      { name: 'pqPublicKey', type: 'bytes' },
      { name: 'pqSignature', type: 'bytes' },
    ],
    outputs: [],
  },
] as const;

/** A fresh one-time key seed (32 random bytes, hex). */
export const newPqSeed = (): Hex => randomHex(32) as Hex;

export function pqKey(seed: Hex): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const s = hexBytes(seed);
  if (s.length !== 32) throw new Error('ML-DSA seed must be 32 bytes');
  return mldsaKeygen(s);
}

/** keccak256(publicKey) mod r (QuantumAuthPrivacyPool.authKeyHashOf). */
export function authKeyHashOf(publicKey: Uint8Array): bigint {
  return BigInt(keccak256(publicKey)) % R;
}

export const authKeyHashOfSeed = (seed: Hex) => authKeyHashOf(pqKey(seed).publicKey);

/** precommitment of a quantum note = Poseidon(nullifier, secret, authKeyHash). */
export const quantumPrecommitment = (nullifier: bigint, secret: bigint, authKeyHash: bigint) => poseidon3(nullifier, secret, authKeyHash);

/** QuantumAuthPrivacyPool.withdrawAuthMessage(pub) = abi.encode(DOMAIN, chainid, pool, SCOPE, pub). */
export function withdrawAuthMessage(chainId: number, pool: Address, scope: bigint, pub: readonly (bigint | string)[]): Hex {
  if (pub.length !== 7) throw new Error('a quantum withdrawal has 7 public signals');
  return encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256[7]' }],
    [WITHDRAW_AUTH_DOMAIN, BigInt(chainId), pool, scope, pub.map((x) => BigInt(x)) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint]],
  );
}

/** QuantumAuthPrivacyPool.ragequitAuthMessage(value, label, nullifierHash, depositor). */
export function ragequitAuthMessage(chainId: number, pool: Address, scope: bigint, value: bigint, label: bigint, nullifierHash: bigint, depositor: Address): Hex {
  return encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }],
    [RAGEQUIT_AUTH_DOMAIN, BigInt(chainId), pool, scope, value, label, nullifierHash, depositor],
  );
}

/**
 * ML-DSA-65 signature of `message` with the note's one-time key, under the context the on-chain verifier uses
 * (MLDSA65Verifier: pure ML-DSA, ctx "OMEGA/PQVAULT/v1"). Checked locally before it is used.
 */
export function signAuth(seed: Hex, message: Hex): { publicKey: Hex; signature: Hex } {
  const k = pqKey(seed);
  try {
    const msg = hexBytes(message);
    const sig = mldsaSign(k.secretKey, msg, { context: OMEGA_VAULT_CONTEXT });
    if (!mldsaVerify(k.publicKey, msg, sig, OMEGA_VAULT_CONTEXT)) throw new Error('ML-DSA signature did not verify');
    return { publicKey: toHex(k.publicKey), signature: toHex(sig) };
  } finally {
    k.secretKey.fill(0);
  }
}

export function quantumWithdrawCalldata(w: { processor: Address; recipient: Address; feeRecipient: Address; relayFee: bigint; data: Hex }, proof: PlonkProof, pub: readonly string[], auth: { publicKey: Hex; signature: Hex }): Hex {
  return encodeFunctionData({ abi: QUANTUM_POOL_ABI, functionName: 'withdraw', args: [w, proofWords(proof), pub.map((x) => BigInt(x)) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint], auth.publicKey, auth.signature] });
}

/** Quantum pool ragequit: the note's preimage plus the one-time key's signature for exactly this depositor. */
export function quantumRagequitCalldata(n: { value: bigint; label: bigint; nullifier: bigint; secret: bigint }, auth: { publicKey: Hex; signature: Hex }): Hex {
  return encodeFunctionData({ abi: QUANTUM_POOL_ABI, functionName: 'ragequit', args: [n.value, n.label, n.nullifier, n.secret, auth.publicKey, auth.signature] });
}

function hexBytes(h: Hex): Uint8Array {
  const s = h.slice(2);
  if (s.length % 2) throw new Error('odd hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}
