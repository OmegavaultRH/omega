/**
 * Across bridge adapter (intent + relayer). Robinhood Chain (4663) ↔ Ethereum and the other Across destinations below.
 *
 *   How it works: the user deposits into the Across SpokePool on the origin chain. A relayer fronts the output on the
 *   destination chain (seconds) and is repaid later by the Across HubPool on Ethereum after an optimistic (UMA) check.
 *   The user's funds leave their wallet into the SpokePool; if no relayer fills before `fillDeadline`, the deposit is
 *   refunded to the depositor on the origin chain. Trust model: `intent_relayer`.
 *
 * Quotes come from the keyless Across API (`/suggested-fees`). The deposit calldata is built HERE from those numbers,
 * never taken from the API, and only for the pinned SpokePool below. If the API names any other SpokePool, the quote is
 * refused (`AcrossTargetMismatchError`). Approvals are exact-amount. Nothing in this module signs or sends.
 *
 * Verification (read-only, 2026-12-14; docs/research/providers-4663.md §1):
 *   4663 SpokePool 0xD29C…7978: EIP-1967 impl 0x1771c470…edd8; chainId() = 4663; wrappedNativeToken() = WETH 0x0Bd7…AD73;
 *     crossDomainAdmin() = 0xc186…bEda (Across HubPool on Ethereum); pausedDeposits() = false; fillDeadlineBuffer() = 21600;
 *     depositQuoteTimeBuffer() = 3600; the implementation contains the depositV3 (0x7b939232) and deposit (0xad5425c6)
 *     selectors. Listed in across-protocol/contracts broadcast/deployed-addresses.json → chains/4663.
 *   Ethereum SpokePool 0x5c7B…35C5: chainId() = 1; wrappedNativeToken() = WETH 0xC02a…6Cc2; crossDomainAdmin() = HubPool;
 *     pausedDeposits() = false. Same deployment list; also returned as `destinationSpokePoolAddress` by the API.
 * Re-run: OMEGA_LIVE=1 pnpm vitest run packages/chain/src/partnerBridges.live.test.ts
 */
import { decodeEventLog, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import type { ReadClient } from './read.ts';
import { buildAcrossDepositViaOmega, wrapperFee } from './feeWrappers.ts';

type Addr = `0x${string}`;
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export const ACROSS_API = 'https://app.across.to/api' as const;
export const ACROSS_HUB_POOL = '0xc186fA914353c44b2E33eBE05f21846F1048bEda' as const;

export interface AcrossSpokePool {
  chainId: number;
  address: Addr;
  wrappedNative: Addr;
  /** SpokePool.fillDeadlineBuffer(): a fillDeadline further than this from the block time reverts. */
  fillDeadlineBufferSeconds: number;
  /** SpokePool.depositQuoteTimeBuffer(): quoteTimestamp must be within this of the block time. */
  quoteTimeBufferSeconds: number;
  source: string;
  verifiedOn: string;
}

/** Pinned SpokePools. A route whose origin is not listed here is not offered. */
export const ACROSS_SPOKE_POOLS: Readonly<Record<number, AcrossSpokePool>> = {
  4663: { chainId: 4663, address: '0xD29C85F15DF544bA632C9E25829fd29d767d7978', wrappedNative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'across-protocol/contracts broadcast/deployed-addresses.json (chains/4663); docs/research/providers-4663.md', verifiedOn: '2026-12-14' },
  1: { chainId: 1, address: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5', wrappedNative: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'across-protocol/contracts broadcast/deployed-addresses.json (chains/1)', verifiedOn: '2026-12-14' },
  // The SpokePools of the remote chains (remoteChains.ts acrossSpokePool, the one each chain's Omega fee forwarder uses),
  // read on chain 2026-12-22: chainId(), wrappedNativeToken() = the chain's WETH, crossDomainAdmin() = Across HubPool,
  // pausedDeposits() = false, fillDeadlineBuffer() = 21600, depositQuoteTimeBuffer() = 3600.
  8453: { chainId: 8453, address: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64', wrappedNative: '0x4200000000000000000000000000000000000006', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'contracts/deploy/base.config.json fees.acrossSpokePool; read on chain', verifiedOn: '2026-12-22' },
  42161: { chainId: 42161, address: '0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A', wrappedNative: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'contracts/deploy/arbitrum.config.json fees.acrossSpokePool; read on chain', verifiedOn: '2026-12-22' },
  10: { chainId: 10, address: '0x6f26Bf09B1C792e3228e5467807a900A503c0281', wrappedNative: '0x4200000000000000000000000000000000000006', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'contracts/deploy/optimism.config.json fees.acrossSpokePool; read on chain', verifiedOn: '2026-12-22' },
  130: { chainId: 130, address: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64', wrappedNative: '0x4200000000000000000000000000000000000006', fillDeadlineBufferSeconds: 21_600, quoteTimeBufferSeconds: 3_600, source: 'contracts/deploy/unichain.config.json fees.acrossSpokePool; read on chain', verifiedOn: '2026-12-22' },
};

export type BridgeAssetSymbol = 'ETH' | 'WETH' | 'USDG' | 'USDC';
const NATIVE_ADDR = '0x0000000000000000000000000000000000000000' as Addr;

/**
 * Pinned token addresses per chain, as listed by Across `/available-routes` for 4663 (2026-12-14) and matching each
 * chain's canonical WETH / native USDC. The output token of a deposit must equal the entry for its destination chain.
 */
export const BRIDGE_TOKENS: Readonly<Record<number, Partial<Record<BridgeAssetSymbol, { address: Addr; decimals: number }>>>> = {
  4663: { WETH: { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', decimals: 18 }, USDG: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6 } },
  1: { WETH: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 }, USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 } },
  8453: { WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 }, USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 } },
  42161: { WETH: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 }, USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 } },
  10: { WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 }, USDC: { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 } },

  // Added 2026-12-18 from Across /available-routes?originChainId=4663 (destinationToken per route).
  137: { WETH: { address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', decimals: 18 }, USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 } },
  56: { WETH: { address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18 } },
  130: { WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 }, USDC: { address: '0x078D782b760474a361dDA0AF3839290b0EF57AD6', decimals: 6 } },
  480: { WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 }, USDC: { address: '0x79A02482A880bCE3F13e09Da970dC34db4CD24d1', decimals: 6 } },
  57073: { WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 }, USDC: { address: '0x2D270e6886d130D724215A266106e6832161EAEd', decimals: 6 } },
  59144: { WETH: { address: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f', decimals: 18 }, USDC: { address: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', decimals: 6 } },
  324: { WETH: { address: '0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91', decimals: 18 } },
  43114: { USDC: { address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', decimals: 6 } },
  999: { USDC: { address: '0xb88339CB7199b77E23DB6E890353E22632Ba630f', decimals: 6 } },
  143: { USDC: { address: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', decimals: 6 } },
};

/** Destination chains offered from Robinhood Chain (subset of Across routes with pinned output tokens). */
export const PARTNER_DESTINATIONS: readonly { chainId: number; name: string }[] = [
  { chainId: 1, name: 'Ethereum' },
  { chainId: 8453, name: 'Base' },
  { chainId: 42161, name: 'Arbitrum One' },
  { chainId: 10, name: 'OP Mainnet' },
  { chainId: 137, name: 'Polygon' },
  { chainId: 130, name: 'Unichain' },
  { chainId: 59144, name: 'Linea' },
  { chainId: 480, name: 'World Chain' },
  { chainId: 57073, name: 'Ink' },
  { chainId: 324, name: 'zkSync Era' },
  { chainId: 56, name: 'BNB Chain' },
  { chainId: 43114, name: 'Avalanche' },
  { chainId: 999, name: 'HyperEVM' },
  { chainId: 143, name: 'Monad' },
];

/** Which assets can leave Robinhood Chain for a destination (USDG arrives as USDC; some chains take only one). */
export function bridgeAssetsTo(destinationChainId: number): readonly BridgeAssetSymbol[] {
  const d = BRIDGE_TOKENS[destinationChainId];
  if (!d) return [];
  return [...(d.WETH ? (['ETH', 'WETH'] as const) : []), ...(d.USDC ? (['USDG'] as const) : [])];
}

/**
 * What the user asked for, in plain terms. `asset` is what leaves the wallet on the origin chain; the output is the
 * same asset on the destination (ETH/WETH → WETH or ETH; USDG ↔ USDC: Across routes USDG to native USDC).
 */
/** A token the user picked (any token, not only the pinned bridge assets). 'native' = the chain's ETH. */
export interface BridgeTokenRef {
  address: Addr | 'native';
  symbol: string;
  decimals: number;
}

export interface PartnerBridgeRequest {
  originChainId: number;
  destinationChainId: number;
  asset: 'ETH' | 'WETH' | 'USDG' | 'USDC';
  /**
   * Any-token bridging (Relay only): the exact input and output tokens. When set, `asset` is ignored, Across is not
   * offered, and Relay may swap on the origin chain through its pinned approval proxy (checked call by call).
   */
  tokens?: { input: BridgeTokenRef; output: BridgeTokenRef };
  amount: bigint;
  /** The signing wallet on the origin chain. */
  depositor: Addr;
  /** Who receives on the destination chain. */
  recipient: Addr;
}

/**
 * Omega fast-bridge fee (OmegaFeeConfig BRIDGE_FAST, docs/economics/fees.md): `bps` of the amount, paid by the partner
 * to `recipient` (OmegaFeeConfig.feeRecipient). Passed only where the partner API supports an integrator fee:
 *   - Relay `/quote`: `appFees: [{ recipient, fee: "<bps>" }]` (keyless; reported back as `fees.app`).
 *   - Across: the keyless `/suggested-fees` endpoint used here has NO app-fee field. Across app fees need the Swap API
 *     (`appFee`, `appFeeRecipient`) or `/v1/quotes` (`appFeeBps`) with an integrator API key that Across activates,
 *     so no partner-paid app fee is requested from Across (`ACROSS_APP_FEE_SUPPORTED`). Omega's Across fee
 *     (BRIDGE_ACROSS) is instead taken by Omega's own Across contract (`AcrossQuote.viaOmega`, feeWrappers.ts).
 */
export interface PartnerAppFee {
  recipient: Addr;
  bps: number;
}

/**
 * Across integrator (app) fees need a keyed API Omega does not have, so Omega does not use them. The Omega fee on
 * Across (BRIDGE_ACROSS) is taken on chain instead by OmegaAcrossFeeWrapper (`AcrossOmegaFee`).
 */
export const ACROSS_APP_FEE_SUPPORTED = false as const;

/**
 * Omega fee on an Across route, taken by the OmegaAcrossFeeWrapper (BRIDGE_ACROSS, live rate from OmegaFeeConfig).
 * Across is quoted for the NET amount (gross − Omega fee); the wrapper takes the fee and deposits the net amount with
 * the user as depositor (refunds go to the user). Pass only when the wrapper is deployed on the origin chain.
 */
export interface AcrossOmegaFee {
  wrapper: Addr;
  bps: number;
}

export function checkAppFee(f: PartnerAppFee): PartnerAppFee {
  if (!/^0x[0-9a-fA-F]{40}$/.test(f.recipient) || /^0x0{40}$/.test(f.recipient)) throw new Error('app fee recipient must be a non-zero address');
  if (!Number.isInteger(f.bps) || f.bps < 0 || f.bps > 100) throw new Error('app fee must be 0..100 bps (Omega fees are never above 1%)');
  return { recipient: getAddress(f.recipient), bps: f.bps };
}

/** Input / output token pair for a request, from the pinned table. Throws when the pair is not offered. */
export function bridgeTokenPair(r: Pick<PartnerBridgeRequest, 'originChainId' | 'destinationChainId' | 'asset' | 'tokens'>): { inputToken: Addr; outputToken: Addr; native: boolean; outputNative: boolean; custom: boolean; inputDecimals: number; outputDecimals: number; outputSymbol: string } {
  if (r.tokens) {
    const { input, output } = r.tokens;
    const ok = (t: BridgeTokenRef) => (t.address === 'native' || /^0x[0-9a-fA-F]{40}$/.test(t.address)) && Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 36;
    if (!ok(input) || !ok(output)) throw new Error('token address or decimals out of range');
    if (input.address !== 'native' && input.address.toLowerCase() === NATIVE_ADDR) throw new Error('use "native" for ETH');
    return {
      inputToken: input.address === 'native' ? NATIVE_ADDR : (input.address.toLowerCase() as Addr),
      outputToken: output.address === 'native' ? NATIVE_ADDR : (output.address.toLowerCase() as Addr),
      native: input.address === 'native',
      outputNative: output.address === 'native',
      custom: true,
      inputDecimals: input.decimals,
      outputDecimals: output.decimals,
      outputSymbol: output.symbol.slice(0, 24),
    };
  }
  const src = BRIDGE_TOKENS[r.originChainId];
  const dst = BRIDGE_TOKENS[r.destinationChainId];
  if (!src || !dst) throw new Error(`no pinned tokens for ${r.originChainId} → ${r.destinationChainId}`);
  const stable = r.asset === 'USDG' || r.asset === 'USDC';
  const inSym: BridgeAssetSymbol = r.asset === 'ETH' ? 'WETH' : r.asset;
  const outSym: BridgeAssetSymbol = stable ? (dst.USDC ? 'USDC' : 'USDG') : 'WETH';
  const i = src[inSym];
  const o = dst[outSym];
  if (!i || !o) throw new Error(`${r.asset} is not offered from chain ${r.originChainId} to chain ${r.destinationChainId}`);
  return { inputToken: i.address, outputToken: o.address, native: r.asset === 'ETH', outputNative: r.asset === 'ETH', custom: false, inputDecimals: i.decimals, outputDecimals: o.decimals, outputSymbol: outSym };
}

// ------------------------------------------------------------------------------------------------ ABIs
export const ACROSS_SPOKE_POOL_ABI = parseAbi([
  'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes message) payable',
  'function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message) payable',
  'function chainId() view returns (uint256)',
  'function wrappedNativeToken() view returns (address)',
  'function crossDomainAdmin() view returns (address)',
  'function pausedDeposits() view returns (bool)',
  'function fillDeadlineBuffer() view returns (uint32)',
  'function depositQuoteTimeBuffer() view returns (uint32)',
  'event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message)',
]);
export const ACROSS_SELECTORS = { depositV3: '0x7b939232', deposit: '0xad5425c6' } as const;
const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

// ------------------------------------------------------------------------------------------------ quote
const num = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((v) => BigInt(v));
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const AcrossFeesSchema = z.object({
  estimatedFillTimeSec: z.number().nonnegative(),
  timestamp: num,
  isAmountTooLow: z.boolean(),
  quoteBlock: num.optional(),
  exclusiveRelayer: addr,
  exclusivityDeadline: z.number().int().nonnegative(),
  spokePoolAddress: addr,
  destinationSpokePoolAddress: addr.optional(),
  totalRelayFee: z.object({ pct: num, total: num }),
  relayerCapitalFee: z.object({ pct: num, total: num }).optional(),
  relayerGasFee: z.object({ pct: num, total: num }).optional(),
  lpFee: z.object({ pct: num, total: num }).optional(),
  limits: z.object({ minDeposit: num, maxDeposit: num, maxDepositInstant: num.optional() }),
  fillDeadline: num,
  outputAmount: num,
  inputToken: z.object({ address: addr, symbol: z.string(), decimals: z.number().int(), chainId: z.number().int() }).optional(),
  outputToken: z.object({ address: addr, symbol: z.string(), decimals: z.number().int(), chainId: z.number().int() }).optional(),
  id: z.string().max(200).optional(),
});
export type AcrossFeesResponse = z.infer<typeof AcrossFeesSchema>;

export class AcrossTargetMismatchError extends Error {
  readonly code = 'target_mismatch' as const;
  readonly expected: string;
  readonly got: string;
  constructor(expected: string, got: string) {
    super(`Across API named SpokePool ${got}, not the verified ${expected}. Quote refused; nothing was built.`);
    this.expected = expected;
    this.got = got;
  }
}

/** Fee cap: a quote whose total fee exceeds this share of the amount is refused (bps). */
export const PARTNER_MAX_FEE_BPS = 500;

/** Longest exclusive window Omega accepts for an Across relayer. */
export const ACROSS_MAX_EXCLUSIVITY_SECONDS = 600;
/** SpokePool exclusivityParameter: 0 = none; ≤ 1 year = offset in seconds from the deposit; larger = a timestamp. */
export function acrossExclusivitySeconds(param: number, nowSec: number): number {
  if (param === 0) return 0;
  if (param <= 31_536_000) return param;
  return Math.max(0, param - nowSec);
}

export interface AcrossQuote {
  provider: 'across';
  request: PartnerBridgeRequest;
  spokePool: Addr;
  inputToken: Addr;
  outputToken: Addr;
  native: boolean;
  inputAmount: bigint;
  outputAmount: bigint;
  /** inputAmount − outputAmount, in the input token (same decimals for every offered pair). */
  totalFee: bigint;
  fees: { relayerCapital: bigint; relayerGas: bigint; lp: bigint };
  /** Extra relayer fee Omega added so the deposit reaches ACROSS_MIN_FEE_BPS (0 when Across quoted enough). Goes to the relayer, not Omega. */
  feeFloorTopUp: bigint;
  /** Omega fee inside totalFee (0 unless the route goes through the Omega Across contract). */
  omegaFee: bigint;
  /** Set when the deposit goes through OmegaAcrossFeeWrapper: inputAmount is then the GROSS amount, Across was quoted for gross − omegaFee. */
  viaOmega?: AcrossOmegaFee;
  exclusiveRelayer: Addr;
  exclusivityDeadline: number;
  quoteTimestamp: number;
  fillDeadline: number;
  estimatedFillTimeSec: number;
  limits: { minDeposit: bigint; maxDeposit: bigint };
  quoteId?: string;
  fetchedAt: number;
  /** Quote is valid only while the SpokePool accepts its quoteTimestamp; we use a shorter window. */
  expiresAt: number;
  limitations: string[];
}

export const ACROSS_QUOTE_TTL_MS = 60_000;

/**
 * Lowest Across fee (relayer + LP, in bps of the amount Across receives) Omega sends, per origin chain.
 * Across's API quotes some deposits from Robinhood Chain at under 0.02%, and relayers leave those unfilled until they
 * expire and refund hours later (2026-12-20: a 1.136 ETH deposit at 0.009% sat "unfilled"). Of 1,000 deposits from
 * chain 4663 that day, every one at 0.02% or more was filled and every failure was under 0.02%. Omega raises a lower
 * quote to this floor by asking for less output, so relayers take it. Deposits INTO Robinhood Chain filled at any fee.
 */
export const ACROSS_MIN_FEE_BPS: Readonly<Record<number, number>> = { 4663: 5 };

/** The output after the fee floor: never more than Across quoted, never more than amount minus the floor. */
export function acrossFlooredOutput(originChainId: number, amount: bigint, quotedOutput: bigint): bigint {
  const bps = BigInt(ACROSS_MIN_FEE_BPS[originChainId] ?? 0);
  const minFee = (amount * bps + 9_999n) / 10_000n;
  const cap = amount - minFee;
  return quotedOutput < cap ? quotedOutput : cap;
}

export function acrossFeesUrl(r: PartnerBridgeRequest): string {
  const p = bridgeTokenPair(r);
  const q = new URLSearchParams({
    inputToken: getAddress(p.inputToken),
    outputToken: getAddress(p.outputToken),
    originChainId: String(r.originChainId),
    destinationChainId: String(r.destinationChainId),
    amount: r.amount.toString(),
    recipient: getAddress(r.recipient),
    depositor: getAddress(r.depositor),
  });
  return `${ACROSS_API}/suggested-fees?${q}`;
}

async function getJson(fetchFn: FetchLike, url: string, init?: Parameters<FetchLike>[1]): Promise<unknown> {
  const res = await fetchFn(url, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body === 'object' && 'message' in body ? String((body as { message: unknown }).message).slice(0, 200) : `HTTP ${res.status}`;
    throw new Error(`provider answered ${res.status}: ${msg}`);
  }
  return body;
}

/** Validate an API answer against the request and the pinned deployment. Pure; used by quoteAcross and tests. */
export function acrossQuoteFromResponse(r: PartnerBridgeRequest, raw: unknown, now: number): AcrossQuote {
  if (r.tokens) throw new Error('Across moves only ETH, WETH and USDG/USDC; use Relay for other tokens.');
  const pool = ACROSS_SPOKE_POOLS[r.originChainId];
  if (!pool) throw new Error(`Across deposits from chain ${r.originChainId} are not offered (no pinned SpokePool)`);
  if (r.amount <= 0n) throw new Error('amount must be positive');
  const f = AcrossFeesSchema.parse(raw);
  if (f.spokePoolAddress.toLowerCase() !== pool.address.toLowerCase()) throw new AcrossTargetMismatchError(pool.address, f.spokePoolAddress);
  const destPool = ACROSS_SPOKE_POOLS[r.destinationChainId];
  if (destPool && f.destinationSpokePoolAddress && f.destinationSpokePoolAddress.toLowerCase() !== destPool.address.toLowerCase()) throw new AcrossTargetMismatchError(destPool.address, f.destinationSpokePoolAddress);
  const p = bridgeTokenPair(r);
  if (f.inputToken && (f.inputToken.address.toLowerCase() !== p.inputToken.toLowerCase() || f.inputToken.chainId !== r.originChainId)) throw new Error('Across answered for a different input token');
  if (f.outputToken && (f.outputToken.address.toLowerCase() !== p.outputToken.toLowerCase() || f.outputToken.chainId !== r.destinationChainId)) throw new Error('Across answered for a different output token');
  if (f.isAmountTooLow || r.amount < f.limits.minDeposit) throw new Error(`amount is below the Across minimum (${f.limits.minDeposit} base units)`);
  if (r.amount > f.limits.maxDeposit) throw new Error(`amount is above the Across maximum (${f.limits.maxDeposit} base units)`);
  if (p.inputDecimals !== p.outputDecimals) throw new Error('input and output decimals differ; not offered');
  if (f.outputAmount <= 0n || f.outputAmount > r.amount) throw new Error('Across output amount is out of range');
  const outputAmount = acrossFlooredOutput(r.originChainId, r.amount, f.outputAmount);
  if (outputAmount <= 0n) throw new Error('Across output amount is out of range');
  const totalFee = r.amount - outputAmount;
  if (totalFee * 10_000n > r.amount * BigInt(PARTNER_MAX_FEE_BPS)) throw new Error(`Across fee is above ${PARTNER_MAX_FEE_BPS / 100}% of the amount; refused`);
  const nowS = Math.floor(now / 1000);
  const quoteTimestamp = Number(f.timestamp);
  const fillDeadline = Number(f.fillDeadline);
  if (Math.abs(nowS - quoteTimestamp) > pool.quoteTimeBufferSeconds) throw new Error('Across quote timestamp is too far from now; the SpokePool would revert');
  if (fillDeadline <= nowS || fillDeadline > nowS + pool.fillDeadlineBufferSeconds) throw new Error('Across fill deadline is outside the SpokePool window');
  // An exclusive relayer may hold the deposit until its window ends; a long window (from a compromised API) would park
  // the user's funds until the fill deadline. Cap it (audit 2026-12-18, L2).
  if (acrossExclusivitySeconds(f.exclusivityDeadline, nowS) > ACROSS_MAX_EXCLUSIVITY_SECONDS) throw new Error('Across quote gives one relayer too long an exclusive window. Refused.');
  return {
    provider: 'across',
    request: r,
    spokePool: getAddress(pool.address),
    inputToken: getAddress(p.inputToken),
    outputToken: getAddress(p.outputToken),
    native: p.native,
    inputAmount: r.amount,
    outputAmount,
    totalFee,
    fees: { relayerCapital: f.relayerCapitalFee?.total ?? 0n, relayerGas: f.relayerGasFee?.total ?? 0n, lp: f.lpFee?.total ?? 0n },
    feeFloorTopUp: f.outputAmount - outputAmount,
    omegaFee: 0n,
    exclusiveRelayer: getAddress(f.exclusiveRelayer),
    exclusivityDeadline: f.exclusivityDeadline,
    quoteTimestamp,
    fillDeadline,
    estimatedFillTimeSec: f.estimatedFillTimeSec,
    limits: { minDeposit: f.limits.minDeposit, maxDeposit: f.limits.maxDeposit },
    ...(f.id ? { quoteId: f.id } : {}),
    fetchedAt: now,
    expiresAt: now + ACROSS_QUOTE_TTL_MS,
    limitations: [
      'A relayer fronts your funds on the destination chain; Across repays it later after an optimistic check on Ethereum. You trust that a relayer fills, or that the deposit is refunded after the fill deadline.',
      `If nobody fills by ${new Date(fillDeadline * 1000).toISOString()}, the deposit is refunded to your address on the origin chain (refunds are batched and can take hours).`,
      'Public on both chains: amounts, addresses and timing are visible.',
      'Fees and timing come from the Across API; Omega checks them against your request and builds the deposit itself.',
    ],
  };
}

/** Fetch and validate an Across quote (keyless API, read-only). */
export async function quoteAcross(r: PartnerBridgeRequest, opts: { fetchFn?: FetchLike; now?: number; signal?: AbortSignal; omegaFee?: AcrossOmegaFee } = {}): Promise<AcrossQuote> {
  if (r.tokens) throw new Error('Across moves only ETH, WETH and USDG/USDC; use Relay for other tokens.');
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const net = opts.omegaFee ? acrossNetRequest(r, opts.omegaFee) : r;
  const raw = await getJson(fetchFn, acrossFeesUrl(net), opts.signal ? { signal: opts.signal } : undefined);
  const q = acrossQuoteFromResponse(net, raw, opts.now ?? Date.now());
  return opts.omegaFee ? withAcrossOmegaFee(r, q, opts.omegaFee) : q;
}

/** The request Across is quoted for when the Omega fee is taken first: same request, amount = gross − fee. */
export function acrossNetRequest(r: PartnerBridgeRequest, f: AcrossOmegaFee): PartnerBridgeRequest {
  const { net } = wrapperFee(r.amount, f.bps);
  if (net <= 0n) throw new Error('amount is too small after the Omega fee');
  return { ...r, amount: net };
}

/** Turn a quote for the net amount into the user's quote for the gross amount through the Omega Across contract. */
export function withAcrossOmegaFee(r: PartnerBridgeRequest, q: AcrossQuote, f: AcrossOmegaFee): AcrossQuote {
  const { fee, net } = wrapperFee(r.amount, f.bps);
  if (q.inputAmount !== net) throw new Error('Across quote is not for the amount after the Omega fee');
  return {
    ...q,
    request: r,
    inputAmount: r.amount,
    totalFee: r.amount - q.outputAmount,
    omegaFee: fee,
    viaOmega: { wrapper: getAddress(f.wrapper), bps: f.bps },
    limitations: [...q.limitations, `Sent through the Omega Across contract: it takes the Omega fee (${(f.bps / 100).toFixed(2)}%) and deposits the rest into Across in the same transaction, with you as the depositor (refunds come back to you).`],
  };
}

// ------------------------------------------------------------------------------------------------ build
export interface PartnerCall {
  chainId: number;
  to: Addr;
  data: Hex;
  value: bigint;
}

/** SpokePool.depositV3 with every field from the validated quote. Recipient, tokens and chain come from the request. */
export function buildAcrossDeposit(q: AcrossQuote, now = Date.now()): PartnerCall {
  const pool = ACROSS_SPOKE_POOLS[q.request.originChainId];
  if (!pool || pool.address.toLowerCase() !== q.spokePool.toLowerCase()) throw new Error('quote SpokePool is not the pinned SpokePool');
  if (now >= q.expiresAt) throw new Error('Across quote expired; fetch a new one');
  if (q.outputAmount <= 0n) throw new Error('refusing a deposit with zero output');
  if (q.viaOmega) {
    const c = buildAcrossDepositViaOmega(
      q.request.originChainId,
      q.viaOmega.wrapper,
      { recipient: q.request.recipient, inputToken: q.inputToken, outputToken: q.outputToken, inputAmount: q.inputAmount, outputAmount: q.outputAmount, destinationChainId: q.request.destinationChainId, exclusiveRelayer: q.exclusiveRelayer, quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusivityDeadline: q.exclusivityDeadline },
      q.native,
      q.viaOmega.bps,
      BigInt(Math.min(q.fillDeadline, Math.floor(q.expiresAt / 1000) + 20 * 60)),
    );
    return { chainId: c.chainId, to: c.to, data: c.data, value: c.value };
  }
  const data = encodeFunctionData({
    abi: ACROSS_SPOKE_POOL_ABI,
    functionName: 'depositV3',
    args: [getAddress(q.request.depositor), getAddress(q.request.recipient), q.inputToken, q.outputToken, q.inputAmount, q.outputAmount, BigInt(q.request.destinationChainId), q.exclusiveRelayer, q.quoteTimestamp, q.fillDeadline, q.exclusivityDeadline, '0x'],
  });
  return { chainId: q.request.originChainId, to: getAddress(pool.address), data, value: q.native ? q.inputAmount : 0n };
}

/** token.approve(spender, amount): exactly the (gross) deposit amount, to the SpokePool or the Omega Across contract. Only for ERC-20 input. */
export function buildAcrossApproval(q: AcrossQuote): PartnerCall | null {
  if (q.native) return null;
  return { chainId: q.request.originChainId, to: q.inputToken, data: encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approve', args: [acrossSpender(q), q.inputAmount] }), value: 0n };
}

/** Who the ERC-20 approval goes to: the Omega Across contract when the route goes through it, else the SpokePool. */
export function acrossSpender(q: AcrossQuote): Addr {
  return q.viaOmega ? getAddress(q.viaOmega.wrapper) : q.spokePool;
}

// ------------------------------------------------------------------------------------------------ status
export type AcrossFillStatus = 'pending' | 'filled' | 'expired' | 'refunded' | 'slow_fill_requested' | 'not_indexed' | 'unknown';

export interface AcrossStatus {
  status: AcrossFillStatus;
  depositId?: string;
  destinationChainId?: number;
  fillTx?: Hex;
  refundTx?: Hex;
  observedAt: number;
  source: string;
}

const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const AcrossStatusSchema = z.object({
  status: z.string().max(40),
  depositId: z.union([z.string(), z.number()]).optional(),
  destinationChainId: z.number().int().optional().nullable(),
  fillTx: hash.nullable().optional(),
  depositRefundTxHash: hash.nullable().optional(),
});

export function acrossStatusFromResponse(raw: unknown, now: number): AcrossStatus {
  if (raw && typeof raw === 'object' && 'error' in raw && String((raw as { error: unknown }).error) === 'DepositNotFoundException') return { status: 'not_indexed', observedAt: now, source: ACROSS_API };
  const s = AcrossStatusSchema.parse(raw);
  const map: Record<string, AcrossFillStatus> = { pending: 'pending', filled: 'filled', expired: 'expired', refunded: 'refunded', slowFillRequested: 'slow_fill_requested' };
  return {
    status: map[s.status] ?? 'unknown',
    ...(s.depositId !== undefined ? { depositId: String(s.depositId) } : {}),
    ...(s.destinationChainId ? { destinationChainId: s.destinationChainId } : {}),
    ...(s.fillTx ? { fillTx: s.fillTx as Hex } : {}),
    ...(s.depositRefundTxHash ? { refundTx: s.depositRefundTxHash as Hex } : {}),
    observedAt: now,
    source: ACROSS_API,
  };
}

/** Fill status from the Across indexer, by origin transaction hash (read-only). */
export async function acrossDepositStatus(originChainId: number, depositTxHash: Hex, opts: { fetchFn?: FetchLike; now?: number } = {}): Promise<AcrossStatus> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(depositTxHash)) throw new Error('deposit tx hash must be 32 bytes');
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const res = await fetchFn(`${ACROSS_API}/deposit/status?originChainId=${originChainId}&depositTxHash=${depositTxHash}`);
  const body = await res.json().catch(() => null);
  return acrossStatusFromResponse(body, opts.now ?? Date.now());
}

export interface AcrossDepositEvent {
  depositId: bigint;
  destinationChainId: bigint;
  depositor: Addr;
  recipient: Addr;
  inputToken: Addr;
  outputToken: Addr;
  inputAmount: bigint;
  outputAmount: bigint;
  fillDeadline: number;
}

/** bytes32 → address when the upper 12 bytes are zero; otherwise null (a non-EVM recipient). */
export function bytes32ToAddress(b: Hex): Addr | null {
  const h = b.toLowerCase();
  if (!/^0x0{24}[0-9a-f]{40}$/.test(h)) return null;
  return getAddress(`0x${h.slice(26)}`);
}

/** FundsDeposited events emitted by the pinned SpokePool in a receipt's logs. */
export function parseAcrossDeposits(chainId: number, logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[]): AcrossDepositEvent[] {
  const pool = ACROSS_SPOKE_POOLS[chainId];
  if (!pool) return [];
  const out: AcrossDepositEvent[] = [];
  for (const l of logs) {
    if (l.address.toLowerCase() !== pool.address.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: ACROSS_SPOKE_POOL_ABI, eventName: 'FundsDeposited', topics: l.topics as [Hex, ...Hex[]], data: l.data });
      const a = e.args;
      const dep = bytes32ToAddress(a.depositor);
      const rec = bytes32ToAddress(a.recipient);
      const inT = bytes32ToAddress(a.inputToken);
      const outT = bytes32ToAddress(a.outputToken);
      if (!dep || !rec || !inT || !outT) continue;
      out.push({ depositId: a.depositId, destinationChainId: a.destinationChainId, depositor: dep, recipient: rec, inputToken: inT, outputToken: outT, inputAmount: a.inputAmount, outputAmount: a.outputAmount, fillDeadline: a.fillDeadline });
    } catch {
      /* not a FundsDeposited log */
    }
  }
  return out;
}

/** Read the deposit event from the origin-chain receipt (so the tracker shows on-chain facts next to the API status). */
export async function readAcrossDeposit(rc: ReadClient, txHash: Hex): Promise<{ status: 'not_found' | 'pending' | 'reverted' | 'ok'; deposits: AcrossDepositEvent[]; block?: bigint }> {
  const receipt = await rc.client.getTransactionReceipt({ hash: txHash }).catch(() => undefined);
  if (!receipt) {
    const tx = await rc.client.getTransaction({ hash: txHash }).catch(() => undefined);
    return { status: tx ? 'pending' : 'not_found', deposits: [] };
  }
  if (receipt.status === 'reverted') return { status: 'reverted', deposits: [], block: receipt.blockNumber };
  return { status: 'ok', deposits: parseAcrossDeposits(rc.chain.id, receipt.logs as never), block: receipt.blockNumber };
}

/** Read-only re-check of a pinned SpokePool (live test and optional UI re-check). Never signs or sends. */
export async function verifyAcrossSpokePool(rc: ReadClient, pool: AcrossSpokePool): Promise<{ label: string; ok: boolean; detail: string }[]> {
  const r = <T>(fn: string) => rc.client.readContract({ address: pool.address, abi: ACROSS_SPOKE_POOL_ABI, functionName: fn as never }) as Promise<T>;
  const code = await rc.client.getCode({ address: pool.address });
  const chainId = await r<bigint>('chainId');
  const weth = await r<string>('wrappedNativeToken');
  const admin = await r<string>('crossDomainAdmin');
  const paused = await r<boolean>('pausedDeposits');
  const buf = await r<number>('fillDeadlineBuffer');
  return [
    { label: 'SpokePool has code', ok: !!code && code !== '0x', detail: `${code ? (code.length - 2) / 2 : 0} bytes` },
    { label: 'chainId()', ok: chainId === BigInt(pool.chainId), detail: String(chainId) },
    { label: 'wrappedNativeToken()', ok: weth.toLowerCase() === pool.wrappedNative.toLowerCase(), detail: weth },
    { label: 'crossDomainAdmin() = Across HubPool', ok: admin.toLowerCase() === ACROSS_HUB_POOL.toLowerCase(), detail: admin },
    { label: 'pausedDeposits() = false', ok: paused === false, detail: String(paused) },
    { label: 'fillDeadlineBuffer()', ok: Number(buf) === pool.fillDeadlineBufferSeconds, detail: String(buf) },
  ];
}
