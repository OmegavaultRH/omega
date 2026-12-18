/**
 * Canonical OMEGA vault payloads — byte-exact implementation of docs/key-lifecycle.md §6 and
 * contracts/src/vault/OmegaVaultTypes.sol.
 *
 *   DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
 *   domainSeparator = keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("OMEGA PQ Vault"), keccak256("1"), chainId, vault))
 *   digest(struct)  = keccak256(0x19 ‖ 0x01 ‖ domainSeparator ‖ structHash)
 *
 *   OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,
 *                    address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,
 *                    uint256 nonce,uint64 expiry)
 *   structHash = keccak256(abi.encode(ACTION_TYPEHASH, ...12 fields))  — payload = the abi.encode bytes (416 B)
 *
 *   OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)
 *   OmegaVaultRecovery(bytes32 recoveryKeyHash,bytes32 newDeviceKeyHash,bytes32 challengeHash,uint256 recoveryNonce,uint64 expiry)
 *
 * ML-DSA-65 message = the 32-byte digest, ctx = "OMEGA/PQVAULT/v1".
 *
 * Canonical form per action (§6.1 table; any field not listed MUST be zero; maxFee/feeRecipient/nonce/expiry/
 * deviceKeyHash are common; feeRecipient 0 means "whoever submits"):
 *   1 TRANSFER            asset (0 = native), amount, recipient ≠ 0 and ≠ vault
 *   2 APPROVE             asset ≠ 0, amount < 2^256−1 (0 revokes), recipient = spender ≠ 0 and ≠ vault
 *   3 EXECUTE             amount = native value, target ≠ 0, dataHash = keccak256(calldata) ≠ 0
 *   4 ENROLL_DEVICE       dataHash = new keyHash, extra = challengeHash ≠ 0
 *   5 REVOKE_DEVICE       dataHash = keyHash to revoke
 *   6 SET_CALL_PERMISSION amount ∈ {0,1}, target ≠ 0, extra = bytes4 selector left-aligned (allow: selector not in
 *                         FORBIDDEN_EXECUTE_SELECTORS, target ≠ vault / verifier)
 *   7 CANCEL_RECOVERY     dataHash = pending newDeviceKeyHash
 *   8 ROTATE_RECOVERY     amount = delay seconds (2–90 days), dataHash = new recovery keyHash, extra = challengeHash ≠ 0
 *   9 TRANSFER_NFT        asset = ERC-721 token ≠ 0 and ≠ vault, amount = tokenId (0 allowed), recipient = to ≠ 0 and ≠ vault
 *  10 LP_WITHDRAW         asset = Uniswap v3 NonfungiblePositionManager ≠ 0 and ≠ vault, amount = tokenId,
 *                         recipient = collect recipient ≠ 0 and ≠ asset (the vault itself is allowed),
 *                         dataHash = lpTermsHash(terms) (OmegaLpWithdraw hashStruct, see LP_WITHDRAW_TYPE)
 */
import { encodeAbiParameters, hashTypedData, keccak256, toBytes, type Hex } from 'viem';

export const VAULT_DOMAIN_NAME = 'OMEGA PQ Vault';
export const VAULT_DOMAIN_VERSION = '1';
export const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
export const ACTION_TYPE =
  'OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)';
export const POSSESSION_TYPE = 'OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)';
export const RECOVERY_TYPE = 'OmegaVaultRecovery(bytes32 recoveryKeyHash,bytes32 newDeviceKeyHash,bytes32 challengeHash,uint256 recoveryNonce,uint64 expiry)';
export const LP_WITHDRAW_TYPE =
  'OmegaLpWithdraw(uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline,uint128 amount0Max,uint128 amount1Max,bool burn)';
export const DOMAIN_TYPEHASH = keccak256(toBytes(DOMAIN_TYPE));
export const ACTION_TYPEHASH = keccak256(toBytes(ACTION_TYPE));
export const POSSESSION_TYPEHASH = keccak256(toBytes(POSSESSION_TYPE));
export const RECOVERY_TYPEHASH = keccak256(toBytes(RECOVERY_TYPE));
export const LP_WITHDRAW_TYPEHASH = keccak256(toBytes(LP_WITHDRAW_TYPE));

export const VAULT_ACTIONS = {
  TRANSFER: 1,
  APPROVE: 2,
  EXECUTE: 3,
  ENROLL_DEVICE: 4,
  REVOKE_DEVICE: 5,
  SET_CALL_PERMISSION: 6,
  CANCEL_RECOVERY: 7,
  ROTATE_RECOVERY: 8,
  /** Appended after 1..8; existing numbers never change. */
  TRANSFER_NFT: 9,
  /** Uniswap v3 position exit with signed terms (protected liquidity). */
  LP_WITHDRAW: 10,
} as const;
export type VaultActionName = keyof typeof VAULT_ACTIONS;

/** 0 = no waiting time (owner 2026-12-17). Vaults from the first mainnet factory still need 2 days: see the web app. */
export const MIN_RECOVERY_DELAY = 0n;
export const MAX_RECOVERY_DELAY = 90n * 86_400n;
/** §4: clients set expiry ≤ now + 15 min by default. */
export const DEFAULT_MAX_EXPIRY_SECONDS = 900n;

export const ZERO32 = `0x${'0'.repeat(64)}` as const;
const ZERO_ADDR = `0x${'0'.repeat(40)}` as const;
const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;
const UINT128_MAX = (1n << 128n) - 1n;

export interface VaultAction {
  actionType: number;
  deviceKeyHash: Hex;
  asset: Hex;
  amount: bigint;
  recipient: Hex;
  target: Hex;
  dataHash: Hex;
  extra: Hex;
  maxFee: bigint;
  feeRecipient: Hex;
  nonce: bigint;
  expiry: bigint;
}

export interface VaultDomain {
  chainId: number;
  vault: Hex;
}

type Field = 'asset' | 'amount' | 'recipient' | 'target' | 'dataHash' | 'extra';
/** Fields each action may set; every other per-action field must be zero. */
const ALLOWED: Readonly<Record<VaultActionName, readonly Field[]>> = {
  TRANSFER: ['asset', 'amount', 'recipient'],
  APPROVE: ['asset', 'amount', 'recipient'],
  EXECUTE: ['amount', 'target', 'dataHash'],
  ENROLL_DEVICE: ['dataHash', 'extra'],
  REVOKE_DEVICE: ['dataHash'],
  SET_CALL_PERMISSION: ['amount', 'target', 'extra'],
  CANCEL_RECOVERY: ['dataHash'],
  ROTATE_RECOVERY: ['amount', 'dataHash', 'extra'],
  TRANSFER_NFT: ['asset', 'amount', 'recipient'],
  LP_WITHDRAW: ['asset', 'amount', 'recipient', 'dataHash'],
};
/** Fields that must be non-zero. */
const REQUIRED: Readonly<Record<VaultActionName, readonly Field[]>> = {
  TRANSFER: ['recipient'],
  APPROVE: ['asset', 'recipient'],
  EXECUTE: ['target', 'dataHash'],
  ENROLL_DEVICE: ['dataHash', 'extra'],
  REVOKE_DEVICE: ['dataHash'],
  SET_CALL_PERMISSION: ['target', 'extra'],
  CANCEL_RECOVERY: ['dataHash'],
  ROTATE_RECOVERY: ['dataHash', 'extra'],
  TRANSFER_NFT: ['asset', 'recipient'],
  LP_WITHDRAW: ['asset', 'recipient', 'dataHash'],
};

/**
 * Selectors OmegaVault.isForbiddenSelector refuses to allowlist (byte-exact mirror; red-team VR-01/VR-05 parity).
 * Approvals go through APPROVE, ERC-20/native moves through TRANSFER, ERC-721 moves through TRANSFER_NFT.
 */
export const FORBIDDEN_EXECUTE_SELECTORS: readonly Hex[] = [
  '0x095ea7b3', // approve(address,uint256)
  '0x39509351', // increaseAllowance(address,uint256)
  '0xa22cb465', // setApprovalForAll(address,bool)
  '0xd505accf', // EIP-2612 permit
  '0x8fcbaf0c', // DAI-style permit
  '0x87517c45', // Permit2 approve(address,address,uint160,uint48)
  '0x23b872dd', // transferFrom(address,address,uint256) — ERC-20 and ERC-721
  '0xa9059cbb', // transfer(address,uint256)
  '0x42842e0e', // ERC-721 safeTransferFrom(address,address,uint256)
  '0xb88d4fde', // ERC-721 safeTransferFrom(address,address,uint256,bytes)
  '0xac9650d8', // multicall(bytes[])
  '0xf242432a', // ERC-1155 safeTransferFrom
  '0x2eb2c2d6', // ERC-1155 safeBatchTransferFrom
  '0x9bd9bbc6', // ERC-777 send
  '0x62ad1b83', // ERC-777 operatorSend
  '0x959b8c3f', // ERC-777 authorizeOperator
  '0x4000aea0', // ERC-677 / ERC-1363 transferAndCall(address,uint256,bytes)
  '0x1296ee62', // ERC-1363 transferAndCall(address,uint256)
  '0xd8fbe994', // ERC-1363 transferFromAndCall(address,address,uint256)
  '0xc1d34b89', // ERC-1363 transferFromAndCall(address,address,uint256,bytes)
  '0x3177029f', // ERC-1363 approveAndCall(address,uint256)
  '0xcae9ca51', // approveAndCall(address,uint256,bytes)
  '0xd73dd623', // increaseApproval(address,uint256)
  '0x5ae401dc', // multicall(uint256,bytes[])
  '0x1f0464d1', // multicall(bytes32,bytes[])
  '0x2b67b570', // Permit2 permit(PermitSingle)
  '0x2a2d80d1', // Permit2 permit(PermitBatch)
  '0x00000000', // zero selector
  '0x0c49ccbe', // Uniswap v3 decreaseLiquidity — only via LP_WITHDRAW (type 10)
  '0xfc6f7865', // Uniswap v3 collect — only via LP_WITHDRAW
  '0x42966c68', // burn(uint256) — v3 position burn only via LP_WITHDRAW (also ERC-20 burnable)
  // red-team RT2-V-01: no-approval exits on Robinhood Chain / Arbitrum, ERC-6909 and ERC-223 transfer primitives
  '0x205c2878', // aeWETH withdrawTo(address,uint256)
  '0x7b3a3c8b', // L2GatewayRouter outboundTransfer(address,address,uint256,bytes)
  '0xd2ce7d65', // outboundTransfer(address,address,uint256,uint256,uint256,bytes)
  '0x25e16063', // ArbSys withdrawEth(address)
  '0x928c169a', // ArbSys sendTxToL1(address,bytes)
  '0x095bcdb6', // ERC-6909 transfer(address,uint256,uint256)
  '0xfe99049a', // ERC-6909 transferFrom(address,address,uint256,uint256)
  '0x426a8493', // ERC-6909 approve(address,uint256,uint256)
  '0x558a7297', // ERC-6909 setOperator(address,bool)
  '0xbe45fd62', // ERC-223 transfer(address,uint256,bytes)
];

export function isForbiddenSelector(selector: Hex): boolean {
  return FORBIDDEN_EXECUTE_SELECTORS.includes(lc(selector));
}

export class AuthPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthPayloadError';
  }
}

const lc = (h: Hex) => h.toLowerCase() as Hex;
const isAddr = (h: string) => /^0x[0-9a-fA-F]{40}$/.test(h);
const isB32 = (h: string) => /^0x[0-9a-fA-F]{64}$/.test(h);
const isZeroV = (v: bigint | string) => (typeof v === 'bigint' ? v === 0n : /^0x0*$/.test(v));

export function actionName(n: number): VaultActionName {
  const e = Object.entries(VAULT_ACTIONS).find(([, v]) => v === n);
  if (!e) throw new AuthPayloadError(`unknown action type ${n}`);
  return e[0] as VaultActionName;
}

export interface ValidateOptions {
  /** Vault domain: enables recipient ≠ vault checks. */
  domain?: VaultDomain;
  /** The vault's verifier address: enables the SET_CALL_PERMISSION target ≠ verifier check. */
  verifier?: Hex;
  /** Current unix seconds: enables expiry checks (not expired, ≤ now + maxExpirySeconds). */
  nowSeconds?: bigint;
  maxExpirySeconds?: bigint;
}

/** Mirrors the vault's canonical-form checks (and §4 client rules). Throws AuthPayloadError. */
export function validateVaultAction(a: VaultAction, o: ValidateOptions = {}): void {
  const name = actionName(a.actionType);
  for (const k of ['asset', 'recipient', 'target', 'feeRecipient'] as const) if (!isAddr(a[k])) throw new AuthPayloadError(`${k} must be an address`);
  for (const k of ['deviceKeyHash', 'dataHash', 'extra'] as const) if (!isB32(a[k])) throw new AuthPayloadError(`${k} must be bytes32`);
  for (const k of ['amount', 'maxFee', 'nonce'] as const) if (a[k] < 0n || a[k] > UINT256_MAX) throw new AuthPayloadError(`${k} out of uint256 range`);
  if (a.expiry <= 0n || a.expiry > UINT64_MAX) throw new AuthPayloadError('expiry out of uint64 range');
  if (isZeroV(a.deviceKeyHash)) throw new AuthPayloadError('deviceKeyHash required');
  const allowed = new Set<Field>(ALLOWED[name]);
  for (const k of ['asset', 'amount', 'recipient', 'target', 'dataHash', 'extra'] as const) {
    if (!allowed.has(k) && !isZeroV(a[k])) throw new AuthPayloadError(`${k} must be zero for ${name}`);
  }
  for (const k of REQUIRED[name]) if (isZeroV(a[k])) throw new AuthPayloadError(`${k} is required for ${name}`);
  if (name === 'APPROVE' && a.amount === UINT256_MAX) throw new AuthPayloadError('unlimited approvals are refused');
  if (name === 'SET_CALL_PERMISSION') {
    if (a.amount > 1n) throw new AuthPayloadError('amount must be 0 (disallow) or 1 (allow)');
    if (!/^0x[0-9a-fA-F]{8}0{56}$/.test(a.extra)) throw new AuthPayloadError('extra must be a left-aligned bytes4 selector');
    if (a.amount === 1n) {
      if (isForbiddenSelector(a.extra.slice(0, 10) as Hex)) throw new AuthPayloadError('selector cannot be allowlisted (use APPROVE / TRANSFER / TRANSFER_NFT)');
      if (o.domain && lc(a.target) === lc(o.domain.vault)) throw new AuthPayloadError('target cannot be the vault itself');
      if (o.verifier && lc(a.target) === lc(o.verifier)) throw new AuthPayloadError('target cannot be the verifier');
    }
  }
  if (o.domain && name === 'EXECUTE' && lc(a.target) === lc(o.domain.vault)) throw new AuthPayloadError('target cannot be the vault itself');
  if (name === 'ROTATE_RECOVERY' && (a.amount < MIN_RECOVERY_DELAY || a.amount > MAX_RECOVERY_DELAY)) throw new AuthPayloadError('recovery delay must be 0–90 days');
  if (o.domain && (name === 'TRANSFER' || name === 'APPROVE' || name === 'TRANSFER_NFT') && lc(a.recipient) === lc(o.domain.vault)) throw new AuthPayloadError('recipient cannot be the vault itself');
  if (o.domain && name === 'TRANSFER_NFT' && lc(a.asset) === lc(o.domain.vault)) throw new AuthPayloadError('NFT token cannot be the vault itself');
  if (name === 'LP_WITHDRAW') {
    if (o.domain && lc(a.asset) === lc(o.domain.vault)) throw new AuthPayloadError('position manager cannot be the vault itself');
    // The v3 NPM keeps tokens collected "to" itself, where anyone can sweep them.
    if (lc(a.recipient) === lc(a.asset)) throw new AuthPayloadError('recipient cannot be the position manager');
  }
  if (o.nowSeconds !== undefined) {
    if (a.expiry < o.nowSeconds) throw new AuthPayloadError('authorization already expired');
    if (a.expiry > o.nowSeconds + (o.maxExpirySeconds ?? DEFAULT_MAX_EXPIRY_SECONDS)) throw new AuthPayloadError('expiry too far in the future');
  }
}

export function domainSeparator(d: VaultDomain): Hex {
  if (!isAddr(d.vault) || !Number.isSafeInteger(d.chainId) || d.chainId <= 0) throw new AuthPayloadError('invalid domain');
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [DOMAIN_TYPEHASH, keccak256(toBytes(VAULT_DOMAIN_NAME)), keccak256(toBytes(VAULT_DOMAIN_VERSION)), BigInt(d.chainId), lc(d.vault)],
    ),
  );
}

function digestOf(d: VaultDomain, structHash: Hex): Hex {
  return keccak256(`0x1901${domainSeparator(d).slice(2)}${structHash.slice(2)}`);
}

/** abi.encode(ACTION_TYPEHASH, ...fields) — the canonical payload bytes (13 × 32 = 416 bytes). */
export function encodeVaultAuthPayload(a: VaultAction): Hex {
  validateVaultAction(a);
  return encodeAbiParameters(
    [
      { type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' },
      { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint64' },
    ],
    [ACTION_TYPEHASH, a.actionType, a.deviceKeyHash, lc(a.asset), a.amount, lc(a.recipient), lc(a.target), a.dataHash, a.extra, a.maxFee, lc(a.feeRecipient), a.nonce, a.expiry],
  );
}

export function structHash(a: VaultAction): Hex {
  return keccak256(encodeVaultAuthPayload(a));
}

export function vaultAuthDigest(d: VaultDomain, a: VaultAction): Hex {
  return digestOf(d, structHash(a));
}

/** OmegaKeyPossession digest (§6.2). role 1 = device, 2 = recovery. */
export function possessionDigest(d: VaultDomain, role: 1 | 2, keyHash: Hex, challengeHash: Hex): Hex {
  if (!isB32(keyHash) || !isB32(challengeHash)) throw new AuthPayloadError('keyHash and challengeHash must be bytes32');
  return digestOf(d, keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }], [POSSESSION_TYPEHASH, role, keyHash, challengeHash])));
}

export interface RecoveryRequest {
  newDeviceKeyHash: Hex;
  challengeHash: Hex;
  recoveryNonce: bigint;
  expiry: bigint;
}

/** OmegaVaultRecovery digest (§6.3), signed by the recovery key. */
export function recoveryDigest(d: VaultDomain, recoveryKeyHash: Hex, r: RecoveryRequest): Hex {
  if (!isB32(recoveryKeyHash) || !isB32(r.newDeviceKeyHash) || !isB32(r.challengeHash)) throw new AuthPayloadError('bytes32 fields required');
  if (r.expiry <= 0n || r.expiry > UINT64_MAX) throw new AuthPayloadError('expiry out of uint64 range');
  return digestOf(
    d,
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint64' }],
        [RECOVERY_TYPEHASH, recoveryKeyHash, r.newDeviceKeyHash, r.challengeHash, r.recoveryNonce, r.expiry],
      ),
    ),
  );
}

/** Independent cross-check through viem's EIP-712 implementation (used in tests). */
export function vaultAuthDigestViaViem(d: VaultDomain, a: VaultAction): Hex {
  return hashTypedData({
    domain: { name: VAULT_DOMAIN_NAME, version: VAULT_DOMAIN_VERSION, chainId: d.chainId, verifyingContract: lc(d.vault) },
    types: {
      OmegaVaultAction: [
        { name: 'actionType', type: 'uint8' }, { name: 'deviceKeyHash', type: 'bytes32' }, { name: 'asset', type: 'address' },
        { name: 'amount', type: 'uint256' }, { name: 'recipient', type: 'address' }, { name: 'target', type: 'address' },
        { name: 'dataHash', type: 'bytes32' }, { name: 'extra', type: 'bytes32' }, { name: 'maxFee', type: 'uint256' },
        { name: 'feeRecipient', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint64' },
      ],
    },
    primaryType: 'OmegaVaultAction',
    message: { ...a, asset: lc(a.asset), recipient: lc(a.recipient), target: lc(a.target), feeRecipient: lc(a.feeRecipient) },
  });
}

/** Builder with canonical zeros; validates. */
export function buildVaultAction(name: VaultActionName, fields: Partial<VaultAction> & Pick<VaultAction, 'deviceKeyHash' | 'nonce' | 'expiry'>, o: ValidateOptions = {}): VaultAction {
  const a: VaultAction = {
    actionType: VAULT_ACTIONS[name],
    asset: ZERO_ADDR,
    amount: 0n,
    recipient: ZERO_ADDR,
    target: ZERO_ADDR,
    dataHash: ZERO32,
    extra: ZERO32,
    maxFee: 0n,
    feeRecipient: ZERO_ADDR,
    ...fields,
  };
  validateVaultAction(a, o);
  return a;
}

/** Left-aligned bytes4 selector as bytes32 (SET_CALL_PERMISSION.extra). */
export function selectorToExtra(selector: Hex): Hex {
  if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) throw new AuthPayloadError('selector must be 4 bytes');
  return `${lc(selector)}${'0'.repeat(56)}` as Hex;
}

// ---- LP_WITHDRAW (type 10): Uniswap v3 position exit on signed terms -------------------------------------------

/** Exact decreaseLiquidity / collect / burn terms. Bound into the action as dataHash = lpTermsHash(terms). */
export interface LpWithdrawTerms {
  /** decreaseLiquidity amount; 0 = no decrease. */
  liquidity: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  /** decreaseLiquidity deadline (unix s); 0 iff liquidity = 0; otherwise ≤ action expiry. */
  deadline: bigint;
  /** collect caps; both 0 = no collect; UINT128_MAX = everything owed. */
  amount0Max: bigint;
  amount1Max: bigint;
  /** burn the (empty) position NFT after collecting. */
  burn: boolean;
}

export const LP_COLLECT_ALL = UINT128_MAX;

/** Mirrors OmegaVault.withdrawLiquidity's canonical-terms checks. Throws AuthPayloadError. */
export function validateLpTerms(t: LpWithdrawTerms, expiry?: bigint): void {
  for (const k of ['liquidity', 'amount0Max', 'amount1Max'] as const) if (t[k] < 0n || t[k] > UINT128_MAX) throw new AuthPayloadError(`${k} out of uint128 range`);
  for (const k of ['amount0Min', 'amount1Min', 'deadline'] as const) if (t[k] < 0n || t[k] > UINT256_MAX) throw new AuthPayloadError(`${k} out of uint256 range`);
  const collect = t.amount0Max !== 0n || t.amount1Max !== 0n;
  if (t.liquidity === 0n) {
    if (t.amount0Min !== 0n || t.amount1Min !== 0n || t.deadline !== 0n) throw new AuthPayloadError('amount mins and deadline must be zero when no liquidity is removed');
    if (!collect && !t.burn) throw new AuthPayloadError('LP_WITHDRAW does nothing: remove liquidity, collect, or burn');
  } else {
    if (t.deadline === 0n) throw new AuthPayloadError('deadline is required when removing liquidity');
    if (expiry !== undefined && t.deadline > expiry) throw new AuthPayloadError('deadline must not be later than the authorization expiry');
  }
}

/** EIP-712 hashStruct(OmegaLpWithdraw) = keccak256(abi.encode(LP_WITHDRAW_TYPEHASH, ...7 fields)). */
export function lpTermsHash(t: LpWithdrawTerms): Hex {
  validateLpTerms(t);
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bool' }],
      [LP_WITHDRAW_TYPEHASH, t.liquidity, t.amount0Min, t.amount1Min, t.deadline, t.amount0Max, t.amount1Max, t.burn],
    ),
  );
}

export interface LpWithdrawRequest {
  deviceKeyHash: Hex;
  positionManager: Hex;
  tokenId: bigint;
  /** Where collected tokens go: the vault itself (stays protected) or an explicit address. */
  recipient: Hex;
  terms: LpWithdrawTerms;
  nonce: bigint;
  expiry: bigint;
  maxFee?: bigint;
  feeRecipient?: Hex;
}

/** Builds the canonical LP_WITHDRAW action (dataHash = lpTermsHash(terms)) and validates action + terms. */
export function buildLpWithdrawAction(r: LpWithdrawRequest, o: ValidateOptions = {}): VaultAction {
  validateLpTerms(r.terms, r.expiry);
  return buildVaultAction(
    'LP_WITHDRAW',
    { deviceKeyHash: r.deviceKeyHash, asset: r.positionManager, amount: r.tokenId, recipient: r.recipient, dataHash: lpTermsHash(r.terms), nonce: r.nonce, expiry: r.expiry, maxFee: r.maxFee ?? 0n, feeRecipient: r.feeRecipient ?? ZERO_ADDR },
    o,
  );
}

/** Review text for an LP_WITHDRAW with its terms. Refuses terms that do not hash to the action's dataHash. */
export function describeLpWithdraw(d: VaultDomain, a: VaultAction, t: LpWithdrawTerms): string {
  if (a.actionType !== VAULT_ACTIONS.LP_WITHDRAW) throw new AuthPayloadError('not an LP_WITHDRAW action');
  validateLpTerms(t, a.expiry);
  if (lc(lpTermsHash(t)) !== lc(a.dataHash)) throw new AuthPayloadError('terms do not match the signed dataHash');
  const steps: string[] = [];
  if (t.liquidity > 0n) steps.push(`remove liquidity ${t.liquidity} (min ${t.amount0Min} token0 / ${t.amount1Min} token1, deadline ${t.deadline})`);
  if (t.amount0Max !== 0n || t.amount1Max !== 0n) {
    const cap = (v: bigint) => (v === UINT128_MAX ? 'all owed' : `up to ${v}`);
    steps.push(`collect ${cap(t.amount0Max)} token0 and ${cap(t.amount1Max)} token1 to ${lc(a.recipient) === lc(d.vault) ? 'this vault' : a.recipient}`);
  }
  if (t.burn) steps.push('burn the empty position NFT');
  return `${describeVaultAction(d, a)}; terms: ${steps.join(', then ')}`;
}

const fp = (h: Hex) => `${h.slice(0, 10)}…${h.slice(-8)}`;

/** Plain-text summary for the signing screen (§7). UIs add labels, formatting and checksums. */
export function describeVaultAction(d: VaultDomain, a: VaultAction): string {
  const name = actionName(a.actionType);
  const parts = [`${name} on chain ${d.chainId}`, `vault ${d.vault}`, `nonce ${a.nonce}`, `expires ${a.expiry} (unix s)`];
  switch (name) {
    case 'TRANSFER':
      parts.push(`${a.amount} base units of ${isZeroV(a.asset) ? 'native asset' : a.asset} to ${a.recipient}`);
      break;
    case 'APPROVE':
      // ERC-20 only: the vault refuses ERC-721/1155 tokens and requires allowance == amount afterwards (VR-02).
      parts.push(a.amount === 0n ? `revoke ${a.recipient} on ERC-20 ${a.asset}` : `allow ${a.recipient} to spend exactly ${a.amount} base units of ERC-20 ${a.asset}`);
      break;
    case 'EXECUTE':
      parts.push(`call ${a.target} with calldata hash ${a.dataHash} and value ${a.amount}`);
      break;
    case 'ENROLL_DEVICE':
      parts.push(`add device key ${fp(a.dataHash)} (pairing ${fp(a.extra)})`);
      break;
    case 'REVOKE_DEVICE':
      parts.push(`revoke device key ${fp(a.dataHash)}; pending payloads signed by it will stop working`);
      break;
    case 'SET_CALL_PERMISSION':
      parts.push(`${a.amount === 1n ? 'allow' : 'disallow'} ${a.target} selector ${a.extra.slice(0, 10)}`);
      break;
    case 'CANCEL_RECOVERY':
      parts.push(`cancel pending recovery to ${fp(a.dataHash)}`);
      break;
    case 'ROTATE_RECOVERY':
      parts.push(`new recovery key ${fp(a.dataHash)} with delay ${a.amount} s`);
      break;
    case 'TRANSFER_NFT':
      parts.push(`send NFT ${a.asset} token id ${a.amount} to ${a.recipient}`);
      break;
    case 'LP_WITHDRAW':
      parts.push(`withdraw from Uniswap v3 position ${a.amount} at position manager ${a.asset}, proceeds to ${lc(a.recipient) === lc(d.vault) ? 'this vault' : a.recipient}, terms hash ${fp(a.dataHash)}`);
      break;
  }
  parts.push(a.maxFee > 0n ? `max fee ${a.maxFee} wei to ${isZeroV(a.feeRecipient) ? 'the submitter' : a.feeRecipient}` : 'no fee');
  return parts.join('; ');
}
