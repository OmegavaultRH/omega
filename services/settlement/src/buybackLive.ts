/**
 * Live inputs of the buyback planner (buyback.ts), read from the deployed buyback add-on (docs/economics/go-live.md):
 * the policy comes from the BuybackExecutor itself (slippage bound, batch caps, $LOCK) and the adapter's fixed routes;
 * quotes come from Uniswap QuoterV2 (eth_call, never sent), the adapter's spot quote (price impact) and the executor's
 * own TWAP floor. Read-only: nothing here signs or submits. `planLiveBuybacks` returns proposals with unsigned
 * `executeBuyback` calldata for the keeper (roles.keeper) to review and send.
 */
import { encodePacked, parseAbi, type Hex, type PublicClient } from 'viem';
import { PROPOSED_BUYBACK_POLICY, planBuyback, type AttemptHistory, type BuybackPolicy, type BuybackProposal, type QuoteSource } from './buyback.ts';

const NATIVE_SENTINEL: Hex = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
/** Uniswap QuoterV2 on Robinhood Chain 4663 (packages/chain/src/uniswap.ts). */
export const QUOTER_V2_4663: Hex = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7';

export const BUYBACK_ADAPTER_ABI = parseAbi([
  'function LOCK() view returns (address)',
  'function WETH() view returns (address)',
  'function routeAssets() view returns (address[])',
  'function route(address assetIn) view returns ((address mid, uint24 midFee, uint24 lockFee, bool set))',
  'function quoteExactIn(address assetIn, address assetOut, uint256 amountIn) view returns (uint256)',
]);
const RESERVE_ABI = parseAbi(['function reserved(address asset) view returns (uint256)']);
const QUOTER_ABI = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)']);
const X = parseAbi([
  'function maxSlippageBps() view returns (uint256)',
  'function purchaseCount() view returns (uint256)',
  'function getPurchase(uint256 purchaseId) view returns ((uint256 attemptId, address assetIn, address adapter, uint64 blockNumber, uint64 timestamp, uint256 amountIn, uint256 lockOut, uint256 quotedOut))',
  'function markets(address adapter, address assetIn) view returns (address pool, uint32 twapWindow, address hopPool)',
  'function maxBatchIn(address asset) view returns (uint256)',
  'function twapFloor(address adapter, address assetIn, uint256 amountIn) view returns (uint256 twapOut, uint256 floor)',
]);

export interface LiveBuyback {
  executor: Hex;
  adapter: Hex;
  reserve: Hex;
  quoter?: Hex;
}

/** Policy from the deployed contracts: its slippage bound and batch caps, plus the planner's proposed pacing. */
export async function buybackPolicyFromChain(client: PublicClient, l: LiveBuyback, base: BuybackPolicy = PROPOSED_BUYBACK_POLICY): Promise<{ policy: BuybackPolicy; assets: Hex[] }> {
  const [lock, maxSlippageBps, assets] = await Promise.all([
    client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'LOCK' }),
    client.readContract({ address: l.executor, abi: X, functionName: 'maxSlippageBps' }),
    client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'routeAssets' }),
  ]);
  const maxBatchIn: Record<string, bigint> = {};
  for (const a of assets) maxBatchIn[a.toLowerCase()] = await client.readContract({ address: l.executor, abi: X, functionName: 'maxBatchIn', args: [a] });
  return {
    policy: { ...base, maxSlippageBps, maxBatchIn, lockToken: lock.toLowerCase() as Hex, allowlistedAdapters: [l.adapter.toLowerCase() as Hex] },
    assets: assets.map((a) => a.toLowerCase() as Hex),
  };
}

/** Quotes for the planner: QuoterV2 output on the adapter's route, impact vs the spot quote, the executor's TWAP floor. */
export function liveQuoteSource(client: PublicClient, l: LiveBuyback): QuoteSource {
  return async (assetIn, amountIn) => {
    const [lock, weth, r] = await Promise.all([
      client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'LOCK' }),
      client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'WETH' }),
      client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'route', args: [assetIn] }),
    ]);
    if (!r.set) return null;
    const tokenIn = assetIn.toLowerCase() === NATIVE_SENTINEL ? weth : assetIn;
    const path = /^0x0{40}$/i.test(r.mid)
      ? encodePacked(['address', 'uint24', 'address'], [tokenIn, r.lockFee, lock])
      : encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [tokenIn, r.midFee, r.mid, r.lockFee, lock]);
    try {
      const { result } = await client.simulateContract({ address: l.quoter ?? QUOTER_V2_4663, abi: QUOTER_ABI, functionName: 'quoteExactInput', args: [path, amountIn] });
      const quotedOut = result[0];
      const spot = await client.readContract({ address: l.adapter, abi: BUYBACK_ADAPTER_ABI, functionName: 'quoteExactIn', args: [assetIn, lock, amountIn] });
      const priceImpactBps = spot > quotedOut && spot > 0n ? ((spot - quotedOut) * 10_000n) / spot : 0n;
      const twapFloorOut = await client
        .readContract({ address: l.executor, abi: X, functionName: 'twapFloor', args: [l.adapter, assetIn, amountIn] })
        .then((v) => v[1])
        .catch(() => null);
      return { adapter: l.adapter.toLowerCase() as Hex, quotedOut, priceImpactBps, sources: ['uniswap-v3 QuoterV2', 'adapter spot', 'executor TWAP'], twapFloorOut };
    } catch {
      return null;
    }
  };
}

/**
 * Time of the last purchase that traded on a market (forwardReservedLock purchases, adapter 0, do not touch a pool), or
 * null. Looks back at most `lookback` purchases.
 */
export async function lastMarketPurchaseAt(client: PublicClient, executor: Hex, lookback = 20n): Promise<bigint | null> {
  const n = await client.readContract({ address: executor, abi: X, functionName: 'purchaseCount' });
  for (let id = n; id > 0n && id > n - lookback; id--) {
    const p = await client.readContract({ address: executor, abi: X, functionName: 'getPurchase', args: [id] });
    if (!/^0x0{40}$/i.test(p.adapter)) return p.timestamp;
  }
  return null;
}

/** One proposal per market asset, with unsigned calldata (proposal only). */
export async function planLiveBuybacks(client: PublicClient, l: LiveBuyback, history: (asset: Hex) => AttemptHistory = () => ({ lastAttemptAt: null, consecutiveFailures: 0 }), now?: bigint): Promise<BuybackProposal[]> {
  const { policy, assets } = await buybackPolicyFromChain(client, l);
  const ts = now ?? (await client.getBlock()).timestamp;
  const quotes = liveQuoteSource(client, l);
  const out: BuybackProposal[] = [];
  // RT6-E-03: the CLI runs without attempt history, so "one per run" alone lets a second run right after a purchase
  // propose again while the 30-minute average still lags that purchase. The chain knows the last purchase: wait for
  // the market's TWAP window to pass it (every market buys on the same $LOCK pool).
  const lastBuy = await lastMarketPurchaseAt(client, l.executor);
  for (const a of assets) {
    if (lastBuy !== null) {
      const [, window] = await client.readContract({ address: l.executor, abi: X, functionName: 'markets', args: [l.adapter, a] });
      const next = lastBuy + BigInt(window);
      if (ts < next) {
        out.push({ asset: a.toLowerCase() as Hex, status: 'skipped', reasons: [`last buyback at ${lastBuy}; the ${window} s TWAP window must pass it first (not before ${next})`], quote: null, calldata: null, signing: 'never: proposal only' });
        continue;
      }
    }
    if (out.some((p) => p.status === 'proposed')) {
      // Every market buys on the same $LOCK pool: a second buyback in the same run would move the price away from the
      // 30-minute average and fail the executor's floor. One per run; the next run waits for the average to catch up.
      out.push({ asset: a.toLowerCase() as Hex, status: 'skipped', reasons: ['one buyback per run (all markets share the $LOCK pool); run again after 30 minutes'], quote: null, calldata: null, signing: 'never: proposal only' });
      continue;
    }
    const reserved = await client.readContract({ address: l.reserve, abi: RESERVE_ABI, functionName: 'reserved', args: [a] });
    out.push(await planBuyback(a, reserved, policy, history(a), quotes, ts));
  }
  return out;
}
