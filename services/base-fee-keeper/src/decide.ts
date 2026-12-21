/**
 * Pure decisions of the Base fee keeper: which receipts to release, whether a batch is worth bridging, whether an
 * Across quote passes the forwarder's checks (with margins, so a transaction does not revert on the way in) and the
 * keeper's own fee ceiling, and the deterministic settlement id of a batch. No I/O here.
 */
import { encodeAbiParameters, keccak256, type Address, type Hex } from 'viem';
import { acrossExclusivitySeconds, ACROSS_MAX_EXCLUSIVITY_SECONDS } from '@omega/chain';

export interface PendingReceipt {
  key: Hex;
  asset: Address;
  amount: bigint;
  /** FeeCollector receipt timestamp (seconds). */
  timestamp: number;
}

export interface Batch {
  asset: Address;
  keys: Hex[];
  total: bigint;
  /** Latest receipt timestamp in the batch; passed as `notAfter`. */
  notAfter: number;
}

/**
 * Receipts of `asset` old enough to release now: received at or before chainNow − refundWindow − margin. Oldest first,
 * at most `maxKeys`. `notAfter` is the newest timestamp in the batch, which the forwarder accepts while it is at most
 * block.timestamp − REFUND_WINDOW (true for every later block too).
 */
export function pickBatch(receipts: readonly PendingReceipt[], asset: Address, chainNow: number, refundWindow: number, maxKeys: number, marginSec = 60): Batch | null {
  const latest = chainNow - refundWindow - marginSec;
  const ready = receipts
    .filter((r) => r.asset.toLowerCase() === asset.toLowerCase() && r.timestamp <= latest && r.amount > 0n)
    .sort((a, b) => a.timestamp - b.timestamp || (a.key < b.key ? -1 : 1));
  const seen = new Set<string>();
  const picked: PendingReceipt[] = [];
  for (const r of ready) {
    if (picked.length >= maxKeys) break;
    const k = r.key.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    picked.push(r);
  }
  if (picked.length === 0) return null;
  return {
    asset,
    keys: picked.map((r) => r.key),
    total: picked.reduce((s, r) => s + r.amount, 0n),
    notAfter: Math.max(...picked.map((r) => r.timestamp)),
  };
}

/** When the next receipt of `asset` becomes releasable (seconds), or null when none is waiting. */
export function nextReadyAt(receipts: readonly PendingReceipt[], asset: Address, refundWindow: number, marginSec = 60): number | null {
  const ts = receipts.filter((r) => r.asset.toLowerCase() === asset.toLowerCase()).map((r) => r.timestamp);
  return ts.length ? Math.min(...ts) + refundWindow + marginSec : null;
}

/**
 * Settlement id of a batch: the first 8 bytes of keccak256(abi.encode(asset, sorted keys)), never 0. The same batch
 * always gets the same id, so a retried run is recognisable in ReceiptSettled / Bridged logs. (The FeeCollector itself
 * refuses to release a receipt twice; this id is bookkeeping, not the safety check.)
 */
export function settlementIdFor(asset: Address, keys: readonly Hex[]): bigint {
  const sorted = [...keys].map((k) => k.toLowerCase() as Hex).sort();
  const h = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32[]' }], [asset, sorted]));
  const id = BigInt(h) >> 192n;
  return id === 0n ? 1n : id;
}

/** The forwarder's Quote struct. */
export interface ForwarderQuote {
  outputAmount: bigint;
  exclusiveRelayer: Address;
  quoteTimestamp: number;
  fillDeadline: number;
  exclusivityDeadline: number;
}

export interface ForwarderBounds {
  /** OmegaAcrossFeeForwarder.MAX_BRIDGE_FEE_BPS (50). */
  maxBridgeFeeBps: number;
  /** MAX_FILL_WINDOW (6 h). */
  maxFillWindow: number;
  /** MAX_QUOTE_AGE (30 min). */
  maxQuoteAge: number;
}

export const FORWARDER_BOUNDS: ForwarderBounds = { maxBridgeFeeBps: 50, maxFillWindow: 6 * 3600, maxQuoteAge: 30 * 60 };

/** Seconds the keeper keeps clear of each forwarder deadline, so the transaction still passes when it is mined. */
export const QUOTE_MARGINS = { quoteAgeHeadroom: 300, minFillLead: 15 * 60 } as const;

export type QuoteCheck = { ok: true; feeBps: number } | { ok: false; reason: string };

/** Fee of a quote in bps of the amount, rounded up. */
export function feeBpsOf(amount: bigint, outputAmount: bigint): number {
  if (amount <= 0n) return Infinity;
  const fee = amount - outputAmount;
  return Number((fee * 10_000n + amount - 1n) / amount);
}

/**
 * Check a quote for `amount` against the forwarder's on-chain rules (OutputTooHigh / OutputTooLow / BadDeadline /
 * StaleQuote) with margins, plus the keeper's fee ceiling and Omega's exclusivity cap. `chainNow` is the latest Base
 * block timestamp.
 */
export function checkQuote(amount: bigint, q: ForwarderQuote, chainNow: number, keeperMaxFeeBps: number, bounds: ForwarderBounds = FORWARDER_BOUNDS): QuoteCheck {
  if (amount <= 0n) return { ok: false, reason: 'nothing to bridge' };
  if (q.outputAmount <= 0n) return { ok: false, reason: 'quote output is zero' };
  if (q.outputAmount > amount) return { ok: false, reason: 'quote output is above the amount (forwarder: OutputTooHigh)' };
  if (q.outputAmount * 10_000n < amount * BigInt(10_000 - bounds.maxBridgeFeeBps)) return { ok: false, reason: `Across keeps more than ${bounds.maxBridgeFeeBps / 100}% (forwarder: OutputTooLow)` };
  const feeBps = feeBpsOf(amount, q.outputAmount);
  if (feeBps > Math.min(keeperMaxFeeBps, bounds.maxBridgeFeeBps)) return { ok: false, reason: `Across fee ${feeBps} bps is above the keeper ceiling ${keeperMaxFeeBps} bps` };
  if (q.fillDeadline > chainNow + bounds.maxFillWindow) return { ok: false, reason: 'fill deadline is further out than 6 h (forwarder: BadDeadline)' };
  if (q.fillDeadline < chainNow + QUOTE_MARGINS.minFillLead) return { ok: false, reason: 'fill deadline is too close' };
  if (q.quoteTimestamp > chainNow) return { ok: false, reason: 'quote timestamp is ahead of the Base chain (forwarder: StaleQuote); retry shortly' };
  if (q.quoteTimestamp + bounds.maxQuoteAge < chainNow + QUOTE_MARGINS.quoteAgeHeadroom) return { ok: false, reason: 'quote is too old (forwarder: StaleQuote)' };
  if (acrossExclusivitySeconds(q.exclusivityDeadline, chainNow) > ACROSS_MAX_EXCLUSIVITY_SECONDS) return { ok: false, reason: 'quote gives one relayer too long an exclusive window' };
  return { ok: true, feeBps };
}

export type BridgeDecision = { action: 'bridge' } | { action: 'wait'; reason: string };

/** Whether a releasable amount is big enough that the fixed relayer cost does not dominate. */
export function worthBridging(amount: bigint, minBridge: bigint): BridgeDecision {
  if (amount <= 0n) return { action: 'wait', reason: 'nothing releasable' };
  if (amount < minBridge) return { action: 'wait', reason: `below the minimum batch (${amount} < ${minBridge} base units); fees keep accumulating` };
  return { action: 'bridge' };
}

/** Whether a sink balance is worth a flush transaction. */
export function worthFlushing(balance: bigint, minFlush: bigint): boolean {
  return balance > 0n && balance >= minFlush;
}

/** Whether the current Base gas price is acceptable. */
export function gasOk(gasPriceWei: bigint, maxGasWei: bigint): boolean {
  return gasPriceWei <= maxGasWei;
}
