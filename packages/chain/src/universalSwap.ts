/**
 * Calldata, EIP-712 and validation for `OmegaUniversalSwapAdapter.swap(UniversalSwapQuote, bytes)`
 * (contracts/src/dex/OmegaUniversalSwapAdapter.sol, ADR-003 §9). Building only: nothing here signs or sends.
 *
 * The adapter swaps ANY token for ANY token along 1–2 legs (Uniswap v3 path, Uniswap v4 hookless pools, or an
 * allowlisted extension venue) and always takes the Omega fee in a fee asset:
 *   input is a fee asset → from the input; else output is a fee asset → from the output; else the route must have two
 *   legs meeting in a fee asset → from the middle amount.
 * The fee RATE is read live from the governed fee config; the quote binds the exact rate and the adapter refuses the
 * swap if the rate changed since quoting.
 */
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, hashTypedData, isAddress, type Address, type Hex } from 'viem';
import { omegaDeploymentMap } from './deployments.ts';

/** Leg kinds. `v2`: Uniswap v2 path through the allowlisted v2 FACTORY; `venue`: an IOmegaSwapVenue (e.g. Pons v2 curve). */
export const UNIVERSAL_LEG_KIND = { v3: 0, v4: 1, venue: 2, v2: 4 } as const;
export type UniversalLegKind = (typeof UNIVERSAL_LEG_KIND)[keyof typeof UNIVERSAL_LEG_KIND];
export const UNIVERSAL_V4_HOOK_KIND = 3 as const;
export const UNIVERSAL_MAX_LEGS = 2;
export const UNIVERSAL_MAX_HOPS = 4;
/** Contract hard cap (MAX_QUOTE_LIFETIME). The app uses a much shorter lifetime. */
export const UNIVERSAL_MAX_QUOTE_LIFETIME_S = 3600n;
/** Contract hard cap on the fee rate (MAX_FEE_BPS_CEILING). */
export const UNIVERSAL_MAX_FEE_BPS = 100;
export const UNIVERSAL_BPS = 10_000n;
/** Adapter MAX_V4_LP_FEE: v4 pools above 10% static LP fee are refused (trap pools). */
export const UNIVERSAL_MAX_V4_LP_FEE = 100_000;
const DYNAMIC_FEE_FLAG = 0x800000;
export const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;

/** The core OmegaUniversalSwapAdapter per chain (venues behind a 2-day timelock after deployment). */
export const UNIVERSAL_CORE_ADAPTER_DEPLOYMENTS: Readonly<Record<number, Address>> = omegaDeploymentMap('universalSwapAdapter');

/**
 * The OmegaSwapRouter add-on per chain (contracts/src/dex/OmegaSwapRouter.sol, deployments file `swaprouter.json`):
 * the same quote, ABI and checks as the adapter, its initial venues enabled at deployment, every fee to the payments
 * OmegaFeeSink, plus `swapToEth` (a WETH output delivered as ETH).
 */
export const SWAP_ROUTER_DEPLOYMENTS: Readonly<Record<number, Address>> = omegaDeploymentMap('swapRouter');

/**
 * The contract Omega swaps go through on each chain: the swap router add-on when it is deployed, else the core
 * universal adapter. EMPTY: neither is deployed. Everything that reads or builds a swap uses this map, so deploying the
 * router (and regenerating the deployments file) moves the apps to it with no other change.
 */
export const UNIVERSAL_ADAPTER_DEPLOYMENTS: Readonly<Record<number, Address>> = { ...UNIVERSAL_CORE_ADAPTER_DEPLOYMENTS, ...SWAP_ROUTER_DEPLOYMENTS };

/** True when `adapter` is the swap router add-on of `chainId` (it can deliver ETH: `swapToEth`). */
export function isSwapRouter(chainId: number, adapter: string | undefined): boolean {
  const r = SWAP_ROUTER_DEPLOYMENTS[chainId];
  return !!r && !!adapter && r.toLowerCase() === adapter.toLowerCase();
}

/** Whether the active Omega swap contract on `chainId` can pay a WETH output out as native ETH. */
export function canDeliverEth(chainId: number): boolean {
  return !!SWAP_ROUTER_DEPLOYMENTS[chainId];
}

/** Approved starting fee rates (founder decision 2026-12-14). The adapter reads the live value from the fee config. */
export const UNIVERSAL_DEFAULT_FEES = { standardBps: 30, stableBps: 10 } as const;

export interface V4PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface V4Hop {
  key: V4PoolKey;
  zeroForOne: boolean;
}

export interface UniversalLeg {
  kind: UniversalLegKind;
  venue: Address;
  tokenIn: Address;
  tokenOut: Address;
  data: Hex;
}

export interface UniversalSwapQuoteStruct {
  user: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  legs: UniversalLeg[];
  feeToken: Address;
  feeBps: number;
  minAmountOut: bigint;
  recipient: Address;
  nonce: bigint;
  deadline: bigint;
}

export type UniversalFeeSide = 'input' | 'middle' | 'output';

const LEG_COMPONENTS = [
  { name: 'kind', type: 'uint8' },
  { name: 'venue', type: 'address' },
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'data', type: 'bytes' },
] as const;

const QUOTE_COMPONENTS = [
  { name: 'user', type: 'address' },
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'legs', type: 'tuple[]', components: LEG_COMPONENTS },
  { name: 'feeToken', type: 'address' },
  { name: 'feeBps', type: 'uint16' },
  { name: 'minAmountOut', type: 'uint256' },
  { name: 'recipient', type: 'address' },
  { name: 'nonce', type: 'uint256' },
  { name: 'deadline', type: 'uint64' },
] as const;

/** ABI fragments of the adapter that the app needs. */
export const UNIVERSAL_ADAPTER_ABI = [
  {
    type: 'function',
    name: 'swap',
    stateMutability: 'payable',
    inputs: [
      { name: 'q', type: 'tuple', components: QUOTE_COMPONENTS },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'receiptId', type: 'bytes32' },
    ],
  },
  {
    type: 'function',
    name: 'swapToEth',
    stateMutability: 'payable',
    inputs: [{ name: 'q', type: 'tuple', components: QUOTE_COMPONENTS }],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'receiptId', type: 'bytes32' },
    ],
  },
  { type: 'function', name: 'currentFeeBps', stateMutability: 'view', inputs: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }], outputs: [{ name: 'bps', type: 'uint16' }] },
  { type: 'function', name: 'feeSideFor', stateMutability: 'view', inputs: [{ name: 'tokenIn', type: 'address' }, { name: 'mid', type: 'address' }, { name: 'tokenOut', type: 'address' }], outputs: [{ name: 'side', type: 'uint8' }, { name: 'feeToken', type: 'address' }] },
  { type: 'function', name: 'isVenue', stateMutability: 'view', inputs: [{ name: 'venue', type: 'address' }, { name: 'kind', type: 'uint8' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'venueEta', stateMutability: 'view', inputs: [{ name: 'venue', type: 'address' }], outputs: [{ type: 'uint64' }] },
  { type: 'function', name: 'nonceUsed', stateMutability: 'view', inputs: [{ name: 'user', type: 'address' }, { name: 'nonce', type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

const V4_HOPS_PARAM = [
  {
    type: 'tuple[]',
    components: [
      {
        name: 'key',
        type: 'tuple',
        components: [
          { name: 'currency0', type: 'address' },
          { name: 'currency1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
      { name: 'zeroForOne', type: 'bool' },
    ],
  },
] as const;

/** EIP-712 types; must match QUOTE_TYPEHASH / LEG_TYPEHASH in the adapter. */
export const UNIVERSAL_SWAP_TYPES = {
  UniversalSwapQuote: [
    { name: 'user', type: 'address' },
    { name: 'tokenIn', type: 'address' },
    { name: 'tokenOut', type: 'address' },
    { name: 'amountIn', type: 'uint256' },
    { name: 'legs', type: 'Leg[]' },
    { name: 'feeToken', type: 'address' },
    { name: 'feeBps', type: 'uint16' },
    { name: 'minAmountOut', type: 'uint256' },
    { name: 'recipient', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint64' },
  ],
  Leg: [
    { name: 'kind', type: 'uint8' },
    { name: 'venue', type: 'address' },
    { name: 'tokenIn', type: 'address' },
    { name: 'tokenOut', type: 'address' },
    { name: 'data', type: 'bytes' },
  ],
} as const;

// ------------------------------------------------------------------------------------------------ encoding helpers

/** Packed Uniswap v3 path: token | fee(uint24) | token | ... */
export function encodeV3Path(tokens: readonly Address[], fees: readonly number[]): Hex {
  if (tokens.length < 2 || fees.length !== tokens.length - 1) throw new Error('v3 path: need n tokens and n-1 fees');
  if (fees.length > UNIVERSAL_MAX_HOPS) throw new Error(`v3 path: at most ${UNIVERSAL_MAX_HOPS} pools`);
  const types: ('address' | 'uint24')[] = [];
  const values: (Address | number)[] = [];
  tokens.forEach((t, i) => {
    types.push('address');
    values.push(getAddress(t));
    if (i < fees.length) {
      types.push('uint24');
      values.push(fees[i]!);
    }
  });
  return encodePacked(types, values);
}

export function decodeV3Path(path: Hex): { tokens: Address[]; fees: number[] } | null {
  const hex = path.slice(2);
  if (hex.length < 86 || (hex.length / 2 - 20) % 23 !== 0) return null;
  const tokens: Address[] = [];
  const fees: number[] = [];
  let o = 0;
  tokens.push(`0x${hex.slice(o, o + 40)}`.toLowerCase() as Address);
  o += 40;
  while (o < hex.length) {
    fees.push(parseInt(hex.slice(o, o + 6), 16));
    o += 6;
    tokens.push(`0x${hex.slice(o, o + 40)}`.toLowerCase() as Address);
    o += 40;
  }
  return { tokens, fees };
}

export function sortCurrencies(a: Address, b: Address): [Address, Address] {
  return BigInt(a) < BigInt(b) ? [a, b] : [b, a];
}

export function encodeV4Hops(hops: readonly V4Hop[]): Hex {
  if (hops.length === 0 || hops.length > UNIVERSAL_MAX_HOPS) throw new Error(`v4 leg: 1..${UNIVERSAL_MAX_HOPS} pools`);
  return encodeAbiParameters(V4_HOPS_PARAM, [
    hops.map((h) => ({ key: { currency0: getAddress(h.key.currency0), currency1: getAddress(h.key.currency1), fee: h.key.fee, tickSpacing: h.key.tickSpacing, hooks: getAddress(h.key.hooks) }, zeroForOne: h.zeroForOne })),
  ]);
}

export function v3Leg(router: Address, tokens: readonly Address[], fees: readonly number[]): UniversalLeg {
  return { kind: UNIVERSAL_LEG_KIND.v3, venue: router, tokenIn: tokens[0]!, tokenOut: tokens[tokens.length - 1]!, data: encodeV3Path(tokens, fees) };
}

/** One v4 hop leg. `tokenIn`/`tokenOut` are ERC-20s; a native-ETH side of the pool is represented by `weth`. */
export function v4Leg(poolManager: Address, key: V4PoolKey, tokenIn: Address, tokenOut: Address, weth: Address): UniversalLeg {
  const cIn = key.currency0.toLowerCase() === ZERO_ADDR ? (tokenIn.toLowerCase() === weth.toLowerCase() ? key.currency0 : key.currency1) : tokenIn;
  const zeroForOne = cIn.toLowerCase() === key.currency0.toLowerCase();
  return { kind: UNIVERSAL_LEG_KIND.v4, venue: poolManager, tokenIn, tokenOut, data: encodeV4Hops([{ key, zeroForOne }]) };
}

/** Uniswap v2 leg along `path` (2..5 tokens) through the v2 factory the adapter allowlists. */
export function v2Leg(factory: Address, path: readonly Address[]): UniversalLeg {
  if (path.length < 2 || path.length > UNIVERSAL_MAX_HOPS + 1) throw new Error('v2 leg: 2..5 tokens');
  return { kind: UNIVERSAL_LEG_KIND.v2, venue: factory, tokenIn: path[0]!, tokenOut: path[path.length - 1]!, data: encodeAbiParameters([{ type: 'address[]' }], [path.map((a) => getAddress(a))]) };
}

/** Pons v2 bonding-curve leg through the OmegaPonsV2Venue (`data` = abi.encode(curve)). WETH stands in for native ETH. */
export function ponsCurveLeg(venue: Address, curve: Address, tokenIn: Address, tokenOut: Address): UniversalLeg {
  return { kind: UNIVERSAL_LEG_KIND.venue, venue, tokenIn, tokenOut, data: encodeAbiParameters([{ type: 'address' }], [getAddress(curve)]) };
}

export function decodeV4Hops(data: Hex): V4Hop[] | null {
  try {
    const [hops] = decodeAbiParameters(V4_HOPS_PARAM, data) as unknown as [readonly { key: V4PoolKey; zeroForOne: boolean }[]];
    return hops.map((h) => ({ key: { currency0: h.key.currency0, currency1: h.key.currency1, fee: Number(h.key.fee), tickSpacing: Number(h.key.tickSpacing), hooks: h.key.hooks }, zeroForOne: h.zeroForOne }));
  } catch {
    return null;
  }
}

export function decodeV2Path(data: Hex): Address[] | null {
  try {
    return [...(decodeAbiParameters([{ type: 'address[]' }], data)[0] as readonly Address[])];
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ fee placement

/** Mirror of the adapter's rule. `isFeeAsset` must reflect the AssetRegistry (fee asset + StandardERC20). */
export function universalFeeSide(tokenIn: Address, mid: Address | null, tokenOut: Address, isFeeAsset: (t: Address) => boolean): { side: UniversalFeeSide; feeToken: Address } | null {
  if (isFeeAsset(tokenIn)) return { side: 'input', feeToken: tokenIn };
  if (isFeeAsset(tokenOut)) return { side: 'output', feeToken: tokenOut };
  if (mid && isFeeAsset(mid)) return { side: 'middle', feeToken: mid };
  return null;
}

export function universalFee(amount: bigint, feeBps: number): bigint {
  return (amount * BigInt(feeBps)) / UNIVERSAL_BPS;
}

// ------------------------------------------------------------------------------------------------ validation

export type UniversalQuoteErrorCode = 'min_amount_out_zero' | 'deadline_passed' | 'deadline_too_far' | 'zero_amount' | 'fee_too_high' | 'fee_token' | 'route' | 'invalid_recipient' | 'invalid_address';

export class UniversalQuoteError extends Error {
  readonly code: UniversalQuoteErrorCode;
  constructor(code: UniversalQuoteErrorCode, message: string) {
    super(message);
    this.name = 'UniversalQuoteError';
    this.code = code;
  }
}

export interface UniversalValidationOptions {
  nowSeconds?: bigint;
  /** App-side deadline cap (default 30 minutes; the contract allows up to 1 hour). */
  maxDeadlineSeconds?: bigint;
  isFeeAsset?: (t: Address) => boolean;
  adapter?: Address;
  collector?: Address;
  weth?: Address;
  /** v4 hooks the adapter allows; when given, any other hook is refused. */
  approvedHooks?: readonly Address[];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Throws UniversalQuoteError if the quote must not be signed or sent. Mirrors the adapter's static checks. */
export function validateUniversalQuote(q: UniversalSwapQuoteStruct, o: UniversalValidationOptions = {}): UniversalSwapQuoteStruct {
  for (const [k, v] of Object.entries({ user: q.user, tokenIn: q.tokenIn, tokenOut: q.tokenOut, feeToken: q.feeToken, recipient: q.recipient })) {
    if (!isAddress(v, { strict: false })) throw new UniversalQuoteError('invalid_address', `${k} is not an address`);
  }
  if (q.minAmountOut <= 0n) throw new UniversalQuoteError('min_amount_out_zero', 'The minimum you receive is 0, so any price would be accepted. Refusing.');
  const now = o.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
  if (q.deadline < now) throw new UniversalQuoteError('deadline_passed', 'This quote has expired.');
  const cap = o.maxDeadlineSeconds ?? 30n * 60n;
  if (q.deadline > now + (cap < UNIVERSAL_MAX_QUOTE_LIFETIME_S ? cap : UNIVERSAL_MAX_QUOTE_LIFETIME_S)) throw new UniversalQuoteError('deadline_too_far', 'The quote deadline is too far away.');
  if (q.amountIn <= 0n) throw new UniversalQuoteError('zero_amount', 'Amount is 0.');
  if (!Number.isInteger(q.feeBps) || q.feeBps < 0 || q.feeBps > UNIVERSAL_MAX_FEE_BPS) throw new UniversalQuoteError('fee_too_high', `Fee rate ${q.feeBps} bps is above the 1% cap.`);
  const n = q.legs.length;
  if (n < 1 || n > UNIVERSAL_MAX_LEGS) throw new UniversalQuoteError('route', 'A route has 1 or 2 legs.');
  if (same(q.tokenIn, q.tokenOut)) throw new UniversalQuoteError('route', 'Pick two different tokens.');
  if (!same(q.legs[0]!.tokenIn, q.tokenIn) || !same(q.legs[n - 1]!.tokenOut, q.tokenOut)) throw new UniversalQuoteError('route', 'Route ends do not match the tokens.');
  const mid = n === 2 ? q.legs[0]!.tokenOut : null;
  if (mid && (!same(q.legs[1]!.tokenIn, mid) || same(mid, q.tokenIn) || same(mid, q.tokenOut))) throw new UniversalQuoteError('route', 'Route legs do not connect.');
  for (const leg of q.legs) {
    if (leg.kind === UNIVERSAL_LEG_KIND.v3) {
      const p = decodeV3Path(leg.data);
      if (!p || p.fees.length > UNIVERSAL_MAX_HOPS || !same(p.tokens[0]!, leg.tokenIn) || !same(p.tokens[p.tokens.length - 1]!, leg.tokenOut)) throw new UniversalQuoteError('route', 'A Uniswap v3 path does not match its leg.');
    } else if (leg.kind === UNIVERSAL_LEG_KIND.v4) {
      const hops = decodeV4Hops(leg.data);
      if (!hops || hops.length === 0 || hops.length > UNIVERSAL_MAX_HOPS) throw new UniversalQuoteError('route', 'A Uniswap v4 leg is malformed.');
      for (const h of hops) {
        const hookless = BigInt(h.key.hooks) === 0n;
        if (h.key.fee === DYNAMIC_FEE_FLAG ? hookless : h.key.fee > UNIVERSAL_MAX_V4_LP_FEE) throw new UniversalQuoteError('route', 'This route uses a pool with a fee above 10%. Refusing.');
        if (!hookless && o.approvedHooks && !o.approvedHooks.some((x) => same(x, h.key.hooks))) throw new UniversalQuoteError('route', 'This route uses a pool with an unknown hook contract. Refusing.');
      }
    } else if (leg.kind === UNIVERSAL_LEG_KIND.v2) {
      const p = decodeV2Path(leg.data);
      if (!p || p.length < 2 || p.length > UNIVERSAL_MAX_HOPS + 1 || !same(p[0]!, leg.tokenIn) || !same(p[p.length - 1]!, leg.tokenOut)) throw new UniversalQuoteError('route', 'A Uniswap v2 path does not match its leg.');
    } else if (leg.kind !== UNIVERSAL_LEG_KIND.venue) {
      throw new UniversalQuoteError('route', `Unknown route step kind ${leg.kind}.`);
    }
    if (BigInt(leg.venue) === 0n) throw new UniversalQuoteError('route', 'A contract on this route is not deployed yet.');
  }
  if (o.isFeeAsset) {
    const f = universalFeeSide(q.tokenIn, mid, q.tokenOut, o.isFeeAsset);
    if (!f) throw new UniversalQuoteError('fee_token', 'No fee asset (ETH, USDG, …) on this route. Route through one.');
    if (!same(f.feeToken, q.feeToken)) throw new UniversalQuoteError('fee_token', 'The fee token is not the one the adapter would use.');
  }
  const r = q.recipient;
  const forbidden = [q.tokenIn, q.tokenOut, o.adapter, o.collector, o.weth, ...q.legs.flatMap((l) => [l.venue, l.tokenOut])].filter((x): x is Address => !!x);
  if (BigInt(r) <= 2n || forbidden.some((x) => same(x, r))) throw new UniversalQuoteError('invalid_recipient', 'The recipient must be your own account, not a contract on the route.');
  return q;
}

// ------------------------------------------------------------------------------------------------ build

export function universalSwapTypedData(adapter: Address, chainId: number, q: UniversalSwapQuoteStruct) {
  return {
    domain: { name: isSwapRouter(chainId, adapter) ? 'OmegaSwapRouter' : 'OmegaUniversalSwapAdapter', version: '1', chainId, verifyingContract: getAddress(adapter) },
    types: UNIVERSAL_SWAP_TYPES,
    primaryType: 'UniversalSwapQuote' as const,
    message: q,
  };
}

/** The digest the adapter computes in `quoteHash(q)`. */
export function universalQuoteHash(adapter: Address, chainId: number, q: UniversalSwapQuoteStruct): Hex {
  return hashTypedData(universalSwapTypedData(adapter, chainId, q));
}

export interface UniversalSwapTx {
  to: Address;
  data: Hex;
  value: bigint;
}

/**
 * Calldata for `swap(q, signature)`. `payWithEth` sends amountIn as ETH (tokenIn must be WETH; the adapter wraps it).
 * `signature` = '0x' when the user submits directly. `receiveEth` (swap router only): `swapToEth(q)`, the WETH output
 * is delivered as ETH; the user must send it themselves (no signature). Validates first.
 */
export function buildUniversalSwapTx(input: { adapter: Address; quote: UniversalSwapQuoteStruct; signature?: Hex; payWithEth?: boolean; receiveEth?: boolean; weth?: Address } & UniversalValidationOptions): UniversalSwapTx {
  const q = validateUniversalQuote(input.quote, input);
  if (input.payWithEth && (!input.weth || !same(q.tokenIn, input.weth))) throw new UniversalQuoteError('route', 'Paying with ETH needs WETH as the input token.');
  if (input.receiveEth && (!input.weth || !same(q.tokenOut, input.weth))) throw new UniversalQuoteError('route', 'Getting ETH back needs WETH as the output token.');
  if (input.receiveEth && input.signature && input.signature !== '0x') throw new UniversalQuoteError('route', 'Getting ETH back is only possible when you send the swap yourself.');
  const data = input.receiveEth ? encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swapToEth', args: [q] }) : encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [q, input.signature ?? '0x'] });
  return { to: getAddress(input.adapter), data, value: input.payWithEth ? q.amountIn : 0n };
}

/** Fresh unordered nonce (random 128 bits): the adapter's nonces are unordered per user. */
export function randomUniversalNonce(rand: () => Uint8Array = () => crypto.getRandomValues(new Uint8Array(16))): bigint {
  return BigInt(`0x${Array.from(rand(), (b) => b.toString(16).padStart(2, '0')).join('')}`);
}
