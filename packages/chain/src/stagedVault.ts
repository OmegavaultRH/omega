/**
 * OmegaVaultFactoryStaged (docs/multichain/base-vaults-privacy.md): vault creation in two transactions, for chains that
 * refuse a transaction above 2^24 gas (Base, EIP-7825). Each transaction checks one ML-DSA-65 possession proof; the
 * one that records the second proof deploys the same OmegaVault as the one-transaction OmegaVaultFactory.
 *
 * Both keys sign the usual OmegaKeyPossession digest with the vault's EIP-712 domain, but over a challengeHash that
 * binds the creator (the account that sends both transactions):
 *   challengeHash = keccak256(abi.encode(keccak256("OmegaStagedVaultCreation(address creator,bytes32 challenge)"), creator, challenge))
 *
 * Pure builders, decoders and read helpers. Nothing here signs or sends.
 */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { omegaDeployment } from './deployments.ts';
import type { ReadClient } from './read.ts';

/** Base (and any EIP-7825 chain) refuses a transaction with a gas limit above this. */
export const TX_GAS_CAP = 16_777_216n;

/** Chains where vaults are created through OmegaVaultFactoryStaged (deployment key `vaultFactoryStaged`). */
export const STAGED_VAULT_CHAINS: readonly number[] = [8453, 10, 1, 130];

export const STAGED_ROLE = { DEVICE: 1, RECOVERY: 2 } as const;
export type StagedRole = 1 | 2;

/** Seconds a stage lives after its first proof (STAGE_TTL). */
export const STAGE_TTL_SECONDS = 86_400;

/**
 * Gas limits the app sets on each staged-factory and vault transaction on a capped chain, so a wallet never estimates
 * above the cap (measured on a Base fork with real ML-DSA-65 proofs: step 1 about 7.46M, step 2 about 11.2M, a vault
 * transfer about 7.3M, a call with two signature checks about 14.6M). Every limit is below TX_GAS_CAP.
 */
export const STAGED_GAS = {
  /** submitProof when it records the first of the two proofs. */
  firstProof: 9_500_000n,
  /** submitProof when it records the second proof and deploys the vault. */
  secondProof: 13_500_000n,
  cancelStage: 200_000n,
  /** A vault call that checks one ML-DSA-65 signature (transfer, revokeDevice, cancelRecovery). */
  vaultSigned: 9_500_000n,
  /**
   * A vault call that checks two (the authorization and a new key's possession proof: initiateRecovery, enrollDevice,
   * rotateRecovery), about 14.6M gas.
   */
  vaultTwoProofs: 16_300_000n,
  /** finalizeRecovery and other vault calls without a signature check. */
  vaultPlain: 500_000n,
} as const;

const PARAMS = '(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, bytes32 challenge, uint64 recoveryDelay, bytes32 userSalt)';
export const STAGED_VAULT_FACTORY_ABI = parseAbi([
  `function submitProof(${PARAMS} p, uint8 role, (bytes pubkey, bytes signature) proof) returns (address vault)`,
  `function cancelStage(${PARAMS} p)`,
  'function predictVault(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, uint64 recoveryDelay, bytes32 userSalt) view returns (address)',
  'function stagedChallengeHash(address creator, bytes32 challenge) pure returns (bytes32)',
  `function possessionDigest(address creator, ${PARAMS} p, uint8 role) view returns (bytes32)`,
  `function stageId(address creator, ${PARAMS} p) view returns (bytes32)`,
  `function stageOf(address creator, ${PARAMS} p) view returns (uint64 startedAt, uint8 provenRoles, uint64 expiresAt)`,
  'function isVault(address) view returns (bool)',
  'function vaultCount() view returns (uint256)',
  'function vaultAt(uint256) view returns (address)',
  'function verifier() view returns (address)',
  'function STAGE_TTL() view returns (uint64)',
  'function STAGED_CHALLENGE_TYPEHASH() view returns (bytes32)',
  'event KeyProven(bytes32 indexed stageId, address indexed creator, address indexed vault, uint8 role, uint64 expiresAt)',
  'event StageCancelled(bytes32 indexed stageId, address indexed creator, address indexed vault)',
  'event VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay)',
]);

export const SUBMIT_PROOF_SELECTOR = '0x' + keccak256(toBytes('submitProof((bytes32,bytes32,bytes32,uint64,bytes32),uint8,(bytes,bytes))')).slice(2, 10);
export const CANCEL_STAGE_SELECTOR = '0x' + keccak256(toBytes('cancelStage((bytes32,bytes32,bytes32,uint64,bytes32))')).slice(2, 10);

/** The vault configuration and the random challenge, identical in both steps. */
export interface StagedVaultParams {
  deviceKeyHash: Hex;
  recoveryKeyHash: Hex;
  challenge: Hex;
  recoveryDelay: bigint;
  userSalt: Hex;
}

/** The deployed staged factory on a chain, lower case (undefined where there is none). */
export function stagedVaultFactoryFor(chainId: number): Address | undefined {
  if (!STAGED_VAULT_CHAINS.includes(chainId)) return undefined;
  const a = omegaDeployment(chainId, 'vaultFactoryStaged');
  return a ? (a.toLowerCase() as Address) : undefined;
}

export const STAGED_CHALLENGE_TYPEHASH = keccak256(toBytes('OmegaStagedVaultCreation(address creator,bytes32 challenge)'));
const POSSESSION_TYPEHASH = keccak256(toBytes('OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)'));
const DOMAIN_TYPEHASH = keccak256(toBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
const NAME_HASH = keccak256(toBytes('OMEGA PQ Vault'));
const VERSION_HASH = keccak256(toBytes('1'));
const isB32 = (h: string) => /^0x[0-9a-fA-F]{64}$/.test(h);
const ZERO32 = /^0x0{64}$/;

/** The challengeHash both keys sign: binds the creator to the random challenge. */
export function stagedChallengeHash(creator: Address, challenge: Hex): Hex {
  if (!isB32(challenge)) throw new Error('challenge must be bytes32');
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }], [STAGED_CHALLENGE_TYPEHASH, getAddress(creator), challenge]));
}

/**
 * The 32-byte digest the `role` key signs for `creator`: OmegaKeyPossession under the vault's EIP-712 domain
 * (chain id, predicted vault). Equal to the factory's possessionDigest(creator, p, role).
 */
export function stagedPossessionDigest(i: { chainId: number; vault: Address; creator: Address; params: StagedVaultParams; role: StagedRole }): Hex {
  const keyHash = i.role === 1 ? i.params.deviceKeyHash : i.params.recoveryKeyHash;
  if (!isB32(keyHash)) throw new Error('key hash must be bytes32');
  const domain = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }], [DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, BigInt(i.chainId), getAddress(i.vault)]));
  const struct = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }], [POSSESSION_TYPEHASH, i.role, keyHash, stagedChallengeHash(i.creator, i.params.challenge)]));
  return keccak256(encodePacked(['bytes2', 'bytes32', 'bytes32'], ['0x1901', domain, struct]));
}

/** Refuses what the factory refuses before any proof is checked (InvalidParams, NonCanonical). */
export function checkStagedParams(p: StagedVaultParams): void {
  for (const [k, v] of [['deviceKeyHash', p.deviceKeyHash], ['recoveryKeyHash', p.recoveryKeyHash], ['challenge', p.challenge], ['userSalt', p.userSalt]] as const) if (!isB32(v)) throw new Error(`${k} must be bytes32`);
  if (ZERO32.test(p.challenge)) throw new Error('challenge must be non-zero');
  if (ZERO32.test(p.deviceKeyHash) || ZERO32.test(p.recoveryKeyHash)) throw new Error('key hashes must be non-zero');
  if (p.deviceKeyHash.toLowerCase() === p.recoveryKeyHash.toLowerCase()) throw new Error('device and recovery keys must differ');
  if (p.recoveryDelay < 0n || p.recoveryDelay > 90n * 86_400n) throw new Error('recovery delay must be between 0 and 90 days');
}

export interface StagedBuiltTx {
  chainId: number;
  to: Address;
  data: Hex;
  value: bigint;
  /** Explicit gas limit, below TX_GAS_CAP. */
  gas: bigint;
}

const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const asTuple = (p: StagedVaultParams) => ({ deviceKeyHash: p.deviceKeyHash, recoveryKeyHash: p.recoveryKeyHash, challenge: p.challenge, recoveryDelay: p.recoveryDelay, userSalt: p.userSalt });

/**
 * submitProof(p, role, proof). `completes` = this proof is the second one (it deploys the vault and needs the larger
 * gas limit); the caller knows it from stageOf.
 */
export function buildSubmitProofTx(i: { factory: Address; chainId: number; params: StagedVaultParams; role: StagedRole; proof: { publicKey: Uint8Array; signature: Uint8Array }; completes: boolean }): StagedBuiltTx {
  checkStagedParams(i.params);
  if (i.role !== 1 && i.role !== 2) throw new Error('role must be 1 (device) or 2 (recovery)');
  if (i.proof.publicKey.length !== 1952) throw new Error('ML-DSA-65 public keys are 1,952 bytes');
  if (i.proof.signature.length !== 3309) throw new Error('ML-DSA-65 signatures are 3,309 bytes');
  const keyHash = i.role === 1 ? i.params.deviceKeyHash : i.params.recoveryKeyHash;
  if (keccak256(i.proof.publicKey).toLowerCase() !== keyHash.toLowerCase()) throw new Error('the public key does not match the key hash for this role');
  const data = encodeFunctionData({ abi: STAGED_VAULT_FACTORY_ABI, functionName: 'submitProof', args: [asTuple(i.params), i.role, { pubkey: toHex(i.proof.publicKey), signature: toHex(i.proof.signature) }] });
  return { chainId: i.chainId, to: getAddress(i.factory).toLowerCase() as Address, data, value: 0n, gas: i.completes ? STAGED_GAS.secondProof : STAGED_GAS.firstProof };
}

export function buildCancelStageTx(i: { factory: Address; chainId: number; params: StagedVaultParams }): StagedBuiltTx {
  checkStagedParams(i.params);
  const data = encodeFunctionData({ abi: STAGED_VAULT_FACTORY_ABI, functionName: 'cancelStage', args: [asTuple(i.params)] });
  return { chainId: i.chainId, to: getAddress(i.factory).toLowerCase() as Address, data, value: 0n, gas: STAGED_GAS.cancelStage };
}

export type DecodedStagedCall =
  | { fn: 'submitProof'; params: StagedVaultParams; role: number; pubkey: Hex; signature: Hex }
  | { fn: 'cancelStage'; params: StagedVaultParams };

export function decodeStagedFactoryCall(data: Hex): DecodedStagedCall | null {
  try {
    const d = decodeFunctionData({ abi: STAGED_VAULT_FACTORY_ABI, data });
    if (d.functionName === 'submitProof') {
      const [p, role, proof] = d.args as unknown as [StagedVaultParams, number, { pubkey: Hex; signature: Hex }];
      return { fn: 'submitProof', params: p, role, pubkey: proof.pubkey, signature: proof.signature };
    }
    if (d.functionName === 'cancelStage') return { fn: 'cancelStage', params: (d.args as unknown as [StagedVaultParams])[0] };
    return null;
  } catch {
    return null;
  }
}

export interface StagedCheck {
  label: string;
  ok: boolean;
  detail: string;
}

/** Reads a built staged-factory transaction back and compares it with what the screen shows. Any mismatch blocks it. */
export function checkStagedFactoryTx(tx: { chainId: number; to: string; data: Hex; value: bigint; gas?: bigint }, expect: { factory: Address; chainId: number; params: StagedVaultParams; fn: 'submitProof' | 'cancelStage'; role?: StagedRole }): StagedCheck[] {
  const d = decodeStagedFactoryCall(tx.data);
  const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const p = d?.params;
  const sameParams = !!p && same(p.deviceKeyHash, expect.params.deviceKeyHash) && same(p.recoveryKeyHash, expect.params.recoveryKeyHash) && same(p.challenge, expect.params.challenge) && p.recoveryDelay === expect.params.recoveryDelay && same(p.userSalt, expect.params.userSalt);
  const out: StagedCheck[] = [
    { label: 'Calls Omega’s vault factory', ok: same(tx.to, expect.factory) && tx.chainId === expect.chainId, detail: `${tx.to} on chain ${tx.chainId}` },
    { label: expect.fn === 'submitProof' ? 'Submits a key proof' : 'Cancels the unfinished set-up', ok: d?.fn === expect.fn, detail: d?.fn ?? 'not decoded' },
    { label: 'Same vault keys, delay and salt', ok: sameParams, detail: p ? `delay ${p.recoveryDelay}s` : 'not decoded' },
    { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
    { label: 'Gas limit below the network cap', ok: tx.gas !== undefined && tx.gas > 0n && tx.gas < TX_GAS_CAP, detail: `${tx.gas ?? 'unset'} < ${TX_GAS_CAP}` },
  ];
  if (expect.fn === 'submitProof') {
    const keyHash = expect.role === 1 ? expect.params.deviceKeyHash : expect.params.recoveryKeyHash;
    out.push({ label: expect.role === 1 ? 'Proof of the device key' : 'Proof of the backup key', ok: d?.fn === 'submitProof' && d.role === expect.role && same(keccak256(d.pubkey), keyHash), detail: d?.fn === 'submitProof' ? `role ${d.role}` : 'not decoded' });
  }
  return out;
}

export interface StageState {
  startedAt: bigint;
  /** 0 when nothing is recorded or the stage expired. */
  provenRoles: number;
  expiresAt: bigint;
  device: boolean;
  recovery: boolean;
}

export async function readStage(rc: ReadClient, factory: Address, creator: Address, params: StagedVaultParams): Promise<StageState> {
  const [startedAt, provenRoles, expiresAt] = await rc.client.readContract({ address: getAddress(factory), abi: STAGED_VAULT_FACTORY_ABI, functionName: 'stageOf', args: [getAddress(creator), asTuple(params)] });
  const bits = Number(provenRoles);
  return { startedAt, provenRoles: bits, expiresAt, device: (bits & 2) !== 0, recovery: (bits & 4) !== 0 };
}

/** The factory's own digest for `role` (eth_call): the app's digest must equal it before anything is signed or sent. */
export async function readStagedPossessionDigest(rc: ReadClient, factory: Address, creator: Address, params: StagedVaultParams, role: StagedRole): Promise<Hex> {
  return rc.client.readContract({ address: getAddress(factory), abi: STAGED_VAULT_FACTORY_ABI, functionName: 'possessionDigest', args: [getAddress(creator), asTuple(params), role] });
}

/** The next proof to send: the device first, then the recovery key; null when both are recorded. */
export function nextStagedRole(s: Pick<StageState, 'device' | 'recovery'>): StagedRole | null {
  if (!s.device) return 1;
  if (!s.recovery) return 2;
  return null;
}
