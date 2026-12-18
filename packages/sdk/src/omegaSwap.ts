/**
 * Calldata and EIP-712 builder for `OmegaSwapFeeAdapter.swap(SwapQuote, bytes)`
 * (contracts/src/dex/OmegaSwapFeeAdapter.sol, ADR-003 §5.1–5.3). Building only: nothing here signs or sends.
 *
 * The adapter enforces exactly what the user signs. It cannot know the market price, so a quote with
 * `minAmountOut = 0` or a far-future deadline executes if anyone relays it later (red-team RT-DEX-06).
 * This builder therefore refuses, before anything reaches a wallet:
 *   - `minAmountOut = 0` (no slippage protection);
 *   - a deadline that has already passed, or that is more than 30 minutes after `nowSeconds`.
 * It also mirrors the adapter's cheap static checks (fee formula, tokens, recipient) so a quote that the
 * adapter would refuse is caught before the user signs it.
 */
import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from 'viem';

/** Upper bound on how far in the future a quote deadline may be (RT-DEX-06). ADR-003 §5.3 suggests ≤ 2 min. */
export const OMEGA_SWAP_MAX_DEADLINE_SECONDS = 30n * 60n;
export const OMEGA_SWAP_BPS = 10_000n;

export interface OmegaSwapQuote {
  user: Address;
  router: Address;
  tokenIn: Address;
  tokenOut: Address;
  /** Uniswap v3 fee tier of the pool, e.g. 500. */
  poolFee: number;
  /** Gross input pulled from `user`, including the Omega fee. Base units. */
  amountIn: bigint;
  /** Must equal the adapter's immutable FEE_BPS. */
  feeBps: number;
  /** Must equal floor(amountIn * feeBps / 10000). */
  feeAmount: bigint;
  /** Minimum the recipient must actually receive. Must be > 0. */
  minAmountOut: bigint;
  recipient: Address;
  nonce: bigint;
  /** Unix seconds, inclusive. */
  deadline: bigint;
}

export type OmegaSwapQuoteErrorCode =
  | 'min_amount_out_zero'
  | 'deadline_passed'
  | 'deadline_too_far'
  | 'zero_amount'
  | 'fee_mismatch'
  | 'invalid_tokens'
  | 'invalid_recipient'
  | 'invalid_address'
  | 'out_of_range';

export class OmegaSwapQuoteError extends Error {
  readonly code: OmegaSwapQuoteErrorCode;
  constructor(code: OmegaSwapQuoteErrorCode, message: string) {
    super(message);
    this.name = 'OmegaSwapQuoteError';
    this.code = code;
  }
}

export interface OmegaSwapValidationOptions {
  /** Current unix time in seconds. Defaults to the local clock. */
  nowSeconds?: bigint;
  /** The adapter's FEE_BPS, if known; `feeBps` must then match it exactly. */
  expectedFeeBps?: number;
  /** Adapter and collector addresses, refused as recipients like the adapter does. */
  adapter?: Address;
  collector?: Address;
}

const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

/** The fee the adapter expects: floor(amountIn * feeBps / 10000). */
export function omegaSwapFee(amountIn: bigint, feeBps: number): bigint {
  return (amountIn * BigInt(feeBps)) / OMEGA_SWAP_BPS;
}

function nowSecondsDefault(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Throws `OmegaSwapQuoteError` if the quote must not be signed or sent. Returns the quote unchanged otherwise.
 */
export function validateOmegaSwapQuote(q: OmegaSwapQuote, opts: OmegaSwapValidationOptions = {}): OmegaSwapQuote {
  for (const [k, v] of Object.entries({ user: q.user, router: q.router, tokenIn: q.tokenIn, tokenOut: q.tokenOut, recipient: q.recipient })) {
    if (!isAddress(v, { strict: false })) throw new OmegaSwapQuoteError('invalid_address', `${k} is not an address`);
  }
  if (!Number.isInteger(q.poolFee) || q.poolFee < 0 || q.poolFee >= 1 << 24) throw new OmegaSwapQuoteError('out_of_range', 'poolFee must be a uint24');
  if (!Number.isInteger(q.feeBps) || q.feeBps < 0 || q.feeBps >= 1 << 16) throw new OmegaSwapQuoteError('out_of_range', 'feeBps must be a uint16');
  for (const [k, v] of Object.entries({ amountIn: q.amountIn, feeAmount: q.feeAmount, minAmountOut: q.minAmountOut, nonce: q.nonce })) {
    if (v < 0n || v > UINT256_MAX) throw new OmegaSwapQuoteError('out_of_range', `${k} must be a uint256`);
  }
  if (q.deadline < 0n || q.deadline > UINT64_MAX) throw new OmegaSwapQuoteError('out_of_range', 'deadline must be a uint64');

  // RT-DEX-06: slippage and deadline.
  if (q.minAmountOut === 0n) {
    throw new OmegaSwapQuoteError('min_amount_out_zero', 'minAmountOut is 0: the swap would accept any price. Set minAmountOut = expected × (1 − slippage).');
  }
  const now = opts.nowSeconds ?? nowSecondsDefault();
  if (q.deadline < now) throw new OmegaSwapQuoteError('deadline_passed', 'deadline has already passed');
  if (q.deadline > now + OMEGA_SWAP_MAX_DEADLINE_SECONDS) {
    throw new OmegaSwapQuoteError('deadline_too_far', `deadline is more than ${OMEGA_SWAP_MAX_DEADLINE_SECONDS / 60n} minutes away; a signed quote that lives longer can be relayed at a stale price`);
  }

  // Mirrors of the adapter's static checks.
  if (q.amountIn === 0n) throw new OmegaSwapQuoteError('zero_amount', 'amountIn is 0');
  if (opts.expectedFeeBps !== undefined && q.feeBps !== opts.expectedFeeBps) {
    throw new OmegaSwapQuoteError('fee_mismatch', `feeBps ${q.feeBps} differs from the adapter's ${opts.expectedFeeBps}`);
  }
  const fee = omegaSwapFee(q.amountIn, q.feeBps);
  if (q.feeAmount !== fee) throw new OmegaSwapQuoteError('fee_mismatch', `feeAmount ${q.feeAmount} differs from floor(amountIn·feeBps/10000) = ${fee}`);
  if (q.amountIn === q.feeAmount) throw new OmegaSwapQuoteError('zero_amount', 'nothing left to swap after the fee');
  const zero = '0x0000000000000000000000000000000000000000' as Address;
  if (sameAddress(q.tokenIn, q.tokenOut) || sameAddress(q.tokenIn, zero) || sameAddress(q.tokenOut, zero)) {
    throw new OmegaSwapQuoteError('invalid_tokens', 'tokenIn and tokenOut must be two different non-zero tokens');
  }
  const forbidden = [q.router, q.tokenIn, q.tokenOut, opts.adapter, opts.collector].filter((a): a is Address => a !== undefined);
  if (BigInt(q.recipient) <= 2n || forbidden.some((a) => sameAddress(a, q.recipient))) {
    throw new OmegaSwapQuoteError('invalid_recipient', 'recipient is a sentinel, the router, a token, the adapter or the collector');
  }
  return q;
}

/** ABI fragment of `OmegaSwapFeeAdapter.swap`. Selector 0xcda70c80. */
export const OMEGA_SWAP_ADAPTER_ABI = [
  {
    type: 'function',
    name: 'swap',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'q',
        type: 'tuple',
        components: [
          { name: 'user', type: 'address' },
          { name: 'router', type: 'address' },
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'poolFee', type: 'uint24' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'feeBps', type: 'uint16' },
          { name: 'feeAmount', type: 'uint256' },
          { name: 'minAmountOut', type: 'uint256' },
          { name: 'recipient', type: 'address' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint64' },
        ],
      },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'receiptId', type: 'bytes32' },
    ],
  },
] as const;

/** EIP-712 types; must match `QUOTE_TYPEHASH` in the adapter. */
export const OMEGA_SWAP_QUOTE_TYPES = {
  SwapQuote: [
    { name: 'user', type: 'address' },
    { name: 'router', type: 'address' },
    { name: 'tokenIn', type: 'address' },
    { name: 'tokenOut', type: 'address' },
    { name: 'poolFee', type: 'uint24' },
    { name: 'amountIn', type: 'uint256' },
    { name: 'feeBps', type: 'uint16' },
    { name: 'feeAmount', type: 'uint256' },
    { name: 'minAmountOut', type: 'uint256' },
    { name: 'recipient', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint64' },
  ],
} as const;

export interface OmegaSwapBuildInput extends OmegaSwapValidationOptions {
  adapter: Address;
  quote: OmegaSwapQuote;
}

/**
 * EIP-712 typed data for a relayed quote, for the user's wallet to sign (`eth_signTypedData_v4`).
 * Validates first: a quote with `minAmountOut = 0` or a deadline > 30 min out is never offered for signing.
 */
export function buildOmegaSwapTypedData(input: OmegaSwapBuildInput & { chainId: number }) {
  const q = validateOmegaSwapQuote(input.quote, { ...input, adapter: input.adapter });
  return {
    domain: { name: 'OmegaSwapFeeAdapter', version: '0', chainId: input.chainId, verifyingContract: getAddress(input.adapter) },
    types: OMEGA_SWAP_QUOTE_TYPES,
    primaryType: 'SwapQuote' as const,
    message: q,
  };
}

export interface OmegaSwapTx {
  to: Address;
  data: Hex;
  value: 0n;
}

/**
 * Calldata for `swap(q, signature)`. Pass `signature = '0x'` when the user submits directly (msg.sender == user).
 * Validates first, with the same rules as `buildOmegaSwapTypedData`.
 */
export function buildOmegaSwapTx(input: OmegaSwapBuildInput & { signature?: Hex }): OmegaSwapTx {
  const q = validateOmegaSwapQuote(input.quote, { ...input, adapter: input.adapter });
  const data = encodeFunctionData({
    abi: OMEGA_SWAP_ADAPTER_ABI,
    functionName: 'swap',
    args: [q, input.signature ?? '0x'],
  });
  return { to: getAddress(input.adapter), data, value: 0n };
}
