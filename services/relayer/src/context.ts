/**
 * TypeScript mirror of PrivacyPoolBase.computeContext (contracts/src/privacy/PrivacyPoolBase.sol), domain V1:
 *   context = uint256(keccak256(abi.encode(CONTEXT_DOMAIN, chainid, pool, SCOPE, processor, recipient,
 *             feeRecipient, relayFee, keccak256(data)))) % SNARK_SCALAR_FIELD
 * The circuit binds `context` as public signal 5, so recipient, processor, fee recipient, relay fee and the
 * shielded-action data are all fixed by the proof: a relayer cannot change any of them without invalidating it.
 * A plain withdrawal has data = 0x.
 */
import { encodeAbiParameters, keccak256, toHex, type Hex } from 'viem';

export const SNARK_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const CONTEXT_DOMAIN: Hex = keccak256(toHex('OMEGA_PRIVACY_POOL_WITHDRAW_V1'));
/** PrivacyPoolBase.MAX_ACTION_DATA (bytes). */
export const MAX_ACTION_DATA_BYTES = 1024;

export interface Withdrawal {
  processor: `0x${string}`;
  recipient: `0x${string}`;
  feeRecipient: `0x${string}`;
  relayFee: bigint;
  /** Shielded-action data; '0x' for a plain withdrawal. */
  data: Hex;
}

export function computeContext(chainId: number, pool: `0x${string}`, scope: bigint, w: Withdrawal): bigint {
  const enc = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'address' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'bytes32' },
    ],
    [CONTEXT_DOMAIN, BigInt(chainId), pool, scope, w.processor, w.recipient, w.feeRecipient, w.relayFee, keccak256(w.data)],
  );
  return BigInt(keccak256(enc)) % SNARK_SCALAR_FIELD;
}

/** True when the withdrawal is a shielded action (non-empty data). */
export const isAction = (w: Pick<Withdrawal, 'data'>): boolean => w.data !== '0x' && w.data.length > 2;
