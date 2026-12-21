/**
 * Across quote for a forwarder deposit Base (8453) → Robinhood Chain (4663). Uses the keyless `/suggested-fees`
 * endpoint (same URL builder and response schema as the app, packages/chain/src/across.ts) with depositor = the
 * forwarder and recipient = the Robinhood Chain payments sink. The answer is checked against the SpokePool and output
 * token the forwarder itself reports; it only supplies numbers, never a target.
 */
import { getAddress, type Address } from 'viem';
import { acrossFeesUrl, AcrossFeesSchema, type FetchLike } from '@omega/chain';
import { BASE_CHAIN_ID, PINS, ROBINHOOD_CHAIN_ID, type FeeAsset } from './config.ts';
import type { ForwarderQuote } from './decide.ts';

export interface QuoteContext {
  forwarder: Address;
  spokePool: Address;
  destinationSink: Address;
  outputToken: Address;
}

export interface KeeperQuote extends ForwarderQuote {
  quoteId?: string;
  minDeposit: bigint;
  maxDeposit: bigint;
}

export class QuoteRefused extends Error {}

export function quoteUrl(asset: FeeAsset, amount: bigint, ctx: QuoteContext): string {
  return acrossFeesUrl({ originChainId: BASE_CHAIN_ID, destinationChainId: ROBINHOOD_CHAIN_ID, asset: asset.symbol, amount, depositor: ctx.forwarder, recipient: ctx.destinationSink });
}

/** Validate a `/suggested-fees` answer for this forwarder deposit. Pure. */
export function quoteFromResponse(asset: FeeAsset, amount: bigint, ctx: QuoteContext, raw: unknown): KeeperQuote {
  const f = AcrossFeesSchema.parse(raw);
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!eq(f.spokePoolAddress, ctx.spokePool)) throw new QuoteRefused(`Across named SpokePool ${f.spokePoolAddress}, the forwarder uses ${ctx.spokePool}`);
  if (f.destinationSpokePoolAddress && !eq(f.destinationSpokePoolAddress, PINS.acrossSpokePoolRobinhood)) throw new QuoteRefused('Across named another Robinhood Chain SpokePool');
  if (f.outputToken && (!eq(f.outputToken.address, ctx.outputToken) || f.outputToken.chainId !== ROBINHOOD_CHAIN_ID)) throw new QuoteRefused(`Across quoted output ${f.outputToken.address}, the forwarder sends ${ctx.outputToken}`);
  if (f.inputToken && f.inputToken.chainId !== BASE_CHAIN_ID) throw new QuoteRefused('Across quoted another origin chain');
  if (f.isAmountTooLow || amount < f.limits.minDeposit) throw new QuoteRefused(`amount is below the Across minimum (${f.limits.minDeposit})`);
  if (amount > f.limits.maxDeposit) throw new QuoteRefused(`amount is above the Across maximum (${f.limits.maxDeposit})`);
  return {
    outputAmount: f.outputAmount,
    exclusiveRelayer: getAddress(f.exclusiveRelayer),
    quoteTimestamp: Number(f.timestamp),
    fillDeadline: Number(f.fillDeadline),
    exclusivityDeadline: f.exclusivityDeadline,
    minDeposit: f.limits.minDeposit,
    maxDeposit: f.limits.maxDeposit,
    ...(f.id ? { quoteId: f.id } : {}),
  };
}

export async function fetchForwarderQuote(asset: FeeAsset, amount: bigint, ctx: QuoteContext, fetchFn: FetchLike = globalThis.fetch as unknown as FetchLike): Promise<KeeperQuote> {
  const res = await fetchFn(quoteUrl(asset, amount, ctx), { signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body === 'object' && 'message' in body ? String((body as { message: unknown }).message).slice(0, 200) : `HTTP ${res.status}`;
    throw new QuoteRefused(`Across answered ${res.status}: ${msg}`);
  }
  return quoteFromResponse(asset, amount, ctx, body);
}
