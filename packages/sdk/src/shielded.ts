/**
 * Shielded actions (docs/privacy/shielded-actions.md) — client-side builders. Pool and adapter addresses on
 * Robinhood Chain: contracts/deployments/4663/privacy.json. Nothing here signs, proves or sends.
 *
 * A shielded action spends a privacy-pool note straight into a swap, a private send or a bridge-out in one
 * transaction. The spend proof's public `context` commits to every field of the Withdrawal, including
 * keccak256(data), so the relayer (processor) cannot change the action:
 *   context = keccak256(abi.encode(CONTEXT_DOMAIN_V1, chainid, pool, SCOPE, processor, recipient, feeRecipient,
 *             relayFee, keccak256(data))) mod r
 * Mirrors: PrivacyPoolBase.computeContext (Solidity), services/relayer/src/context.ts (vectors:
 * services/relayer/test-vectors/context.json).
 */
import { encodeAbiParameters, getAddress, isAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import {
  CANONICAL_BRIDGE_DEPLOYMENTS,
  MAX_ACTION_DATA_BYTES,
  SHIELDED_BRIDGE_ACTION_PARAMS,
  SHIELDED_SEND_ACTION_PARAMS,
  SHIELDED_SEND_MODE_NOTE,
  SHIELDED_SEND_MODE_STEALTH,
  SHIELDED_SWAP_ACTION_PARAMS,
  SHIELDED_SWAP_MAX_DEADLINE_SECONDS,
  SNARK_SCALAR_FIELD,
  SHIELDED_DEFAULT_MAX_FEE_BPS,
  SHIELDED_MAX_FEE_BPS_CEILING,
  STEALTH_DEPLOYMENTS,
  UNISWAP_V3_DEPLOYMENTS,
} from '@omega/chain';

// Formats and limits live in @omega/chain (privacyPool.ts), shared with the transaction analyzer.
export { MAX_ACTION_DATA_BYTES, SHIELDED_SWAP_MAX_DEADLINE_SECONDS, SNARK_SCALAR_FIELD };
export const SHIELDED_CONTEXT_DOMAIN: Hex = keccak256(toHex('OMEGA_PRIVACY_POOL_WITHDRAW_V1'));

export interface ShieldedWithdrawal {
  processor: Address;
  /** For an action: the adapter contract (ShieldedSwapAdapter / ShieldedSendAdapter / ShieldedBridgeAdapter). */
  recipient: Address;
  feeRecipient: Address;
  relayFee: bigint;
  /** Action data; '0x' for a plain withdrawal. */
  data: Hex;
}

export function computeShieldedContext(chainId: number, pool: Address, scope: bigint, w: ShieldedWithdrawal): bigint {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(w.data)) throw new Error('data must be even-length 0x hex');
  if ((w.data.length - 2) / 2 > MAX_ACTION_DATA_BYTES) throw new Error(`data exceeds ${MAX_ACTION_DATA_BYTES} bytes`);
  const enc = encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
    [SHIELDED_CONTEXT_DOMAIN, BigInt(chainId), pool, scope, w.processor, w.recipient, w.feeRecipient, w.relayFee, keccak256(w.data)],
  );
  return BigInt(keccak256(enc)) % SNARK_SCALAR_FIELD;
}

const addr = (a: string, what: string): Address => {
  if (!isAddress(a, { strict: false })) throw new Error(`${what} must be an address`);
  return getAddress(a);
};
const field = (x: bigint, what: string) => {
  if (x <= 0n || x >= SNARK_SCALAR_FIELD) throw new Error(`${what} must be in (0, r)`);
  return x;
};

// ------------------------------------------------------------------------------------------------ exit path

/**
 * Exit commitment for a note created by an action (ShieldedExit.exitCommitmentFor): keccak256(abi.encode(exitOwner,
 * salt)). The adapter that deposits the note is its on-chain depositor; this commitment lets `exitOwner` (a FRESH
 * address chosen by the note's owner; it stays off-chain until used) ragequit the note through the adapter and get
 * the full value, even if the ASP never approves the note. Using the exit links exitOwner to the note publicly.
 */
export function shieldedExitCommitment(exitOwner: Address, salt: Hex): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) throw new Error('salt must be 32 bytes');
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [addr(exitOwner, 'exitOwner'), salt]));
}

/**
 * `maxFeeBps`: the highest Omega fee (bps) the user accepts for this action; the proof binds it. The adapter charges
 * the current governed rate (OmegaFeeConfig) and reverts with the note unspent if that rate is higher
 * (docs/economics/fees.md). Pass the live rate the user saw; the defaults are the approved starting rates.
 */
function maxFee(bps: number | undefined, fallback: number): number {
  const v = bps ?? fallback;
  if (!Number.isInteger(v) || v < 0 || v > SHIELDED_MAX_FEE_BPS_CEILING) throw new Error('maxFeeBps must be an integer 0..100 (fees are never above 1%)');
  return v;
}

function exitC(c: Hex, what = 'exitCommitment'): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(c) || /^0x0{64}$/.test(c)) throw new Error(`${what} must be a non-zero bytes32 (every created note needs a ragequit path)`);
  return c;
}

// ------------------------------------------------------------------------------------------------ swap

export interface ShieldedSwapAction {
  /** SwapRouter02 enabled in OmegaSwapFeeAdapter (4663: UNISWAP_V3_DEPLOYMENTS[4663].swapRouter02). */
  router: Address;
  poolFee: 100 | 500 | 3000 | 10000;
  /** Minimum output delivered into the output pool, in output-asset base units. Must be > 0. */
  minAmountOut: bigint;
  /** Unix seconds. At most 1 h after execution time. */
  deadline: bigint;
  /** Registered privacy pool of the output asset. */
  outputPool: Address;
  /** The user's new precommitment Poseidon(nullifier, secret) for the output note. */
  outputPrecommitment: bigint;
  /** shieldedExitCommitment(exitOwner, salt): ragequit path for the output note. Required (non-zero). */
  exitCommitment: Hex;
  /** Highest total Omega fee for this private swap (bps). Default: SWAP_SHIELDED starting rate (50 = 0.50 %). */
  maxFeeBps?: number;
}

/**
 * abi.encode(ShieldedSwapAdapter.SwapAction). Refuses minAmountOut = 0 and deadlines that are past or more than
 * 1 h after `nowSeconds`: a proof commits to the data, so a lax value cannot be tightened later without re-proving.
 */
export function encodeShieldedSwap(a: ShieldedSwapAction, nowSeconds: bigint): Hex {
  if (a.minAmountOut <= 0n) throw new Error('minAmountOut must be > 0 (no unprotected swaps)');
  if (a.deadline <= nowSeconds) throw new Error('deadline already passed');
  if (a.deadline > nowSeconds + SHIELDED_SWAP_MAX_DEADLINE_SECONDS) throw new Error('deadline more than 1 h ahead');
  if (![100, 500, 3000, 10000].includes(a.poolFee)) throw new Error('unknown Uniswap v3 fee tier');
  return encodeAbiParameters(
    SHIELDED_SWAP_ACTION_PARAMS,
    [{ router: addr(a.router, 'router'), poolFee: a.poolFee, minAmountOut: a.minAmountOut, deadline: a.deadline, outputPool: addr(a.outputPool, 'outputPool'), outputPrecommitment: field(a.outputPrecommitment, 'outputPrecommitment'), exitCommitment: exitC(a.exitCommitment), maxFeeBps: maxFee(a.maxFeeBps, SHIELDED_DEFAULT_MAX_FEE_BPS.swap) }],
  );
}

/** Official SwapRouter02 for a chain (from @omega/chain), or undefined. */
export const shieldedSwapRouter = (chainId: number): Address | undefined => {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  return d ? getAddress(d.swapRouter02) : undefined;
};

// ------------------------------------------------------------------------------------------------ send

const SEND_TUPLE = SHIELDED_SEND_ACTION_PARAMS;
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const ZERO32 = `0x${'0'.repeat(64)}` as Hex;

/** A "receive code": what a recipient shares so others can send them a new note. Generated in the recipient's wallet. */
export interface ReceiveCode {
  chainId: number;
  pool: Address;
  precommitment: bigint;
  /** The RECIPIENT's shieldedExitCommitment(exitOwner, salt): their ragequit path for the new note. */
  exitCommitment: Hex;
}

const RC_PREFIX = 'omega-rc2';

/**
 * `omega-rc2:<chainId>:<pool>:<precommitment hex>:<exitCommitment hex>`. One code per payment: a precommitment can be
 * used once. (rc1 codes had no exit commitment and are refused: the created note would have no ragequit path.)
 */
export function formatReceiveCode(rc: ReceiveCode): string {
  field(rc.precommitment, 'precommitment');
  return `${RC_PREFIX}:${rc.chainId}:${addr(rc.pool, 'pool')}:${rc.precommitment.toString(16).padStart(64, '0')}:${exitC(rc.exitCommitment).slice(2).toLowerCase()}`;
}

export function parseReceiveCode(s: string): ReceiveCode {
  const m = /^omega-rc2:(\d{1,10}):(0x[0-9a-fA-F]{40}):([0-9a-f]{64}):([0-9a-f]{64})$/.exec(s.trim());
  if (!m) throw new Error('not an omega-rc2 receive code');
  return { chainId: Number(m[1]), pool: addr(m[2]!, 'pool'), precommitment: field(BigInt(`0x${m[3]}`), 'precommitment'), exitCommitment: exitC(`0x${m[4]}`) };
}

/**
 * ShieldedSendAdapter MODE_NOTE: re-deposit into the recipient's pool with their precommitment. The send fee
 * (RELAY_MARGIN, default max 0.10 %) is taken first; the recipient's pool then charges its own deposit fee.
 */
export function encodeShieldedSendNote(rc: ReceiveCode, maxFeeBps?: number): Hex {
  return encodeAbiParameters(SEND_TUPLE, [{ mode: SHIELDED_SEND_MODE_NOTE, pool: addr(rc.pool, 'pool'), precommitment: field(rc.precommitment, 'precommitment'), stealthAddress: ZERO, ephemeralPubKey: '0x', viewTag: 0, exitCommitment: exitC(rc.exitCommitment), maxFeeBps: maxFee(maxFeeBps, SHIELDED_DEFAULT_MAX_FEE_BPS.send) }]);
}

/** ShieldedSendAdapter MODE_STEALTH: pay an ERC-5564 (scheme 1) stealth address; key derivation lives in @omega/crypto. */
export function encodeShieldedSendStealth(p: { stealthAddress: Address; ephemeralPubKey: Hex; viewTag: number; maxFeeBps?: number }): Hex {
  if (!/^0x0[23][0-9a-fA-F]{64}$/.test(p.ephemeralPubKey)) throw new Error('ephemeralPubKey must be a 33-byte compressed secp256k1 key');
  if (!Number.isInteger(p.viewTag) || p.viewTag < 0 || p.viewTag > 255) throw new Error('viewTag must be one byte');
  return encodeAbiParameters(SEND_TUPLE, [{ mode: SHIELDED_SEND_MODE_STEALTH, pool: ZERO, precommitment: 0n, stealthAddress: addr(p.stealthAddress, 'stealthAddress'), ephemeralPubKey: p.ephemeralPubKey, viewTag: p.viewTag, exitCommitment: ZERO32, maxFeeBps: maxFee(p.maxFeeBps, SHIELDED_DEFAULT_MAX_FEE_BPS.send) }]);
}

/** Verified ERC-5564 announcer for the chain (constructor arg of ShieldedSendAdapter), or undefined. */
export const shieldedSendAnnouncer = (chainId: number): Address | undefined => {
  const d = STEALTH_DEPLOYMENTS[chainId];
  return d ? getAddress(d.announcer) : undefined;
};

// ------------------------------------------------------------------------------------------------ bridge

/** ShieldedBridgeAdapter data. `l1Token` = undefined for ETH (ArbSys.withdrawEth). Fee: RELAY_MARGIN (default max 0.10 %). */
export function encodeShieldedBridge(p: { l1Recipient: Address; l1Token?: Address; maxFeeBps?: number }): Hex {
  const to = addr(p.l1Recipient, 'l1Recipient');
  if (to === ZERO) throw new Error('l1Recipient must not be zero');
  return encodeAbiParameters(
    SHIELDED_BRIDGE_ACTION_PARAMS,
    [{ l1Recipient: to, l1Token: p.l1Token ? addr(p.l1Token, 'l1Token') : ZERO, maxFeeBps: maxFee(p.maxFeeBps, SHIELDED_DEFAULT_MAX_FEE_BPS.bridge) }],
  );
}

/** Verified L2GatewayRouter (constructor arg of ShieldedBridgeAdapter for ERC-20), or undefined (ETH only). */
export const shieldedBridgeGatewayRouter = (l2ChainId: number): Address | undefined => {
  const d = CANONICAL_BRIDGE_DEPLOYMENTS[l2ChainId];
  return d ? getAddress(d.l2.gatewayRouter) : undefined;
};
