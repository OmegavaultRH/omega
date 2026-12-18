/**
 * OMEGA privacy-pool and shielded-action call formats (contracts/src/privacy/**). One place for the ABIs and the
 * `Withdrawal.data` payload layouts, shared by the SDK encoders (@omega/sdk shielded.ts), the web builders and the
 * transaction analyzer (@omega/security). Deployed addresses: contracts/deployments/4663/privacy.json.
 *
 * Selectors are checked against contracts/out in packages/security/src/privacyPool.test.ts.
 */
import { parseAbi } from 'viem';

/** BN254 scalar field r: precommitments and field elements must lie in (0, r). */
export const SNARK_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
/** PrivacyPoolBase.MAX_ACTION_DATA. */
export const MAX_ACTION_DATA_BYTES = 1024;
/** OmegaSwapFeeAdapter.MAX_QUOTE_LIFETIME: the swap adapter refuses deadlines further out than this at execution. */
export const SHIELDED_SWAP_MAX_DEADLINE_SECONDS = 3600n;
/** ShieldedSendAdapter modes. */
export const SHIELDED_SEND_MODE_NOTE = 1;
export const SHIELDED_SEND_MODE_STEALTH = 2;
/**
 * Swap / send / bridge payloads end with `uint16 maxFeeBps`: the highest Omega fee the user accepts, bound by the spend
 * proof's context. The adapter charges the CURRENT governed rate (OmegaFeeConfig) and reverts, leaving the note unspent,
 * if that rate is above `maxFeeBps` (docs/economics/fees.md). Never above SHIELDED_MAX_FEE_BPS_CEILING.
 */
export const SHIELDED_MAX_FEE_BPS_CEILING = 100;

const WITHDRAWAL = '(address processor, address recipient, address feeRecipient, uint256 relayFee, bytes data) w';
// PLONK proof: uint256[24] (snarkjs plonk.exportSolidityCallData order).
const PROOF = 'uint256[24] proof';
const POOL_CONFIG = '(address asset, uint16 vettingFeeBps, address feeSink, address aspPostman, uint128 minDeposit) c';

/** PrivacyPoolBase / OmegaPrivacyPool / QuantumAuthPrivacyPool user calls. */
export const PRIVACY_POOL_CALL_ABI = parseAbi([
  'function deposit(address asset, uint256 value, uint256 precommitment) payable returns (uint256)',
  `function withdraw(${WITHDRAWAL}, ${PROOF}, uint256[6] pub)`,
  `function withdraw(${WITHDRAWAL}, ${PROOF}, uint256[7] pub, bytes pqPublicKey, bytes pqSignature)`,
  /** Classical pool, circuit revision 2 (red team RT2-P-07): pub = [commitment, nullifierHash, value, label, context]. */
  `function ragequit(${PROOF}, uint256[5] pub)`,
  'function ragequit(uint256 value, uint256 label, uint256 nullifier, uint256 secret, bytes pqPublicKey, bytes pqSignature)',
]);

/** Context of a classical ragequit proof made for `depositor` (OmegaPrivacyPool.ragequitContext). */
export const PRIVACY_POOL_VIEW_ABI = parseAbi(['function ragequitContext(address depositor) view returns (uint256)']);

/** PrivacyPoolRegistry permissionless calls. */
export const PRIVACY_REGISTRY_CALL_ABI = parseAbi([
  `function createPool(${POOL_CONFIG}) returns (address)`,
  `function createQuantumAuthPool(${POOL_CONFIG}) returns (address)`,
  'function markFull(address pool)',
]);

/** ShieldedExit (inherited by every shielded-action adapter and ShieldedBatchSwap). */
export const SHIELDED_EXIT_CALL_ABI = parseAbi([
  /** Classical pool: the pool's ragequit proof made for depositor = the adapter (no nullifier / secret in calldata). */
  `function exitRagequit(address pool, ${PROOF}, uint256[5] pub, bytes32 salt)`,
  'function exitRagequitPQ(address pool, uint256 value, uint256 label, uint256 nullifier, uint256 secret, bytes pqPublicKey, bytes pqSignature, bytes32 salt)',
]);

/** ShieldedBatchSwap permissionless settlement calls (intents join through a pool withdrawal, see BATCH_INTENT). */
export const SHIELDED_BATCH_CALL_ABI = parseAbi([
  'function execute(bytes32 id, bool[] include) returns (uint256)',
  'function refundExpired(bytes32 id)',
  'function retry(bytes32 id, uint256 i)',
  /** Red team 2 RT2-P-01: the intent's exit owner takes an owed output / refund, or an expired pending intent's input, in public. */
  'function claimOwed(bytes32 id, uint256 i, bytes32 salt)',
]);

// ------------------------------------------------------------------------------------------------ action payloads

/** ShieldedSwapAdapter.SwapAction. */
export const SHIELDED_SWAP_ACTION_PARAMS = [
  { type: 'tuple', components: [{ name: 'router', type: 'address' }, { name: 'poolFee', type: 'uint24' }, { name: 'minAmountOut', type: 'uint256' }, { name: 'deadline', type: 'uint64' }, { name: 'outputPool', type: 'address' }, { name: 'outputPrecommitment', type: 'uint256' }, { name: 'exitCommitment', type: 'bytes32' }, { name: 'maxFeeBps', type: 'uint16' }] },
] as const;

/** ShieldedSendAdapter.SendAction (MODE_NOTE = 1, MODE_STEALTH = 2). */
export const SHIELDED_SEND_ACTION_PARAMS = [
  { type: 'tuple', components: [{ name: 'mode', type: 'uint8' }, { name: 'pool', type: 'address' }, { name: 'precommitment', type: 'uint256' }, { name: 'stealthAddress', type: 'address' }, { name: 'ephemeralPubKey', type: 'bytes' }, { name: 'viewTag', type: 'uint8' }, { name: 'exitCommitment', type: 'bytes32' }, { name: 'maxFeeBps', type: 'uint16' }] },
] as const;

/** ShieldedBridgeAdapter.BridgeAction (l1Token = 0 for ETH). */
export const SHIELDED_BRIDGE_ACTION_PARAMS = [{ type: 'tuple', components: [{ name: 'l1Recipient', type: 'address' }, { name: 'l1Token', type: 'address' }, { name: 'maxFeeBps', type: 'uint16' }] }] as const;

/** ShieldedBatchSwap.IntentData. */
export const SHIELDED_BATCH_INTENT_PARAMS = [
  { type: 'tuple', components: [{ name: 'epoch', type: 'uint64' }, { name: 'router', type: 'address' }, { name: 'poolFee', type: 'uint24' }, { name: 'outputPool', type: 'address' }, { name: 'minAmountOut', type: 'uint256' }, { name: 'outputPrecommitment', type: 'uint256' }, { name: 'refundPrecommitment', type: 'uint256' }, { name: 'exitCommitment', type: 'bytes32' }] },
] as const;
